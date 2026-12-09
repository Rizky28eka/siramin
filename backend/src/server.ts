import pg from 'pg';
import { buildApp } from './app.js';
import { PgAlertStore } from './alerts/pg-store.js';
import { actionForExpiredCommand } from './alerts/rules.js';
import { AlertService, type Notifier } from './alerts/service.js';
import { sweepOffline } from './alerts/sweep.js';
import { GapTracker, PgGapStore } from './gaps/tracker.js';
import { AutoIrrigation } from './auto/controller.js';
import { buildApiApp } from './api/app.js';
import { alertsPort, auditPort, commandPort, zonesPort } from './api/adapters.js';
import { FailureLimiter } from './api/limiter.js';
import { TokenStore } from './api/token-store.js';
import { runMaintenance } from './maintenance/retention.js';
import { AnomalyDetector } from './domain/anomaly.js';
import { demoFromConfig } from './domain/demo-config.js';
import { restorePumpStates } from './anomaly/restore.js';
import { CommandDispatcher } from './commands/dispatcher.js';
import { pgWaterGuard } from './commands/water.js';
import { alertConfigFrom, loadConfig } from './config.js';
import { CommandTracker } from './domain/command-tracker.js';
import { PgPumpLog } from './ingest/pump-log.js';
import { routeMessage } from './ingest/router.js';
import { PgReadingStore } from './ingest/store.js';
import { startSubscriber } from './ingest/subscriber.js';
import { createTelegram } from './telegram/index.js';
import { pgOfflineDevices, pgZones } from './telegram/status.js';

const cfg = loadConfig();
let app = buildApp(); // healthz only, until the database is connected

if (cfg.MQTT_URL && cfg.DATABASE_URL) {
  const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });
  const log = new PgPumpLog(pool);
  const warn = (err: unknown) => console.warn('error:', err instanceof Error ? err.message : err);
  // Telegram is created further down (it needs the alert list); until then alerts are only stored.
  let notifier: Notifier | null = null;
  const alerts = new AlertService({
    config: alertConfigFrom(cfg),
    store: new PgAlertStore(pool),
    notifier: { notify: async (text) => (notifier ? notifier.notify(text) : 0) },
    now: () => Date.now(),
    onError: warn,
  });
  await alerts.init(); // reload alerts that were still active before a restart
  // Missing readings are announced here, on the same notifier as the alerts (wired up below).
  const gaps = new GapTracker({
    store: new PgGapStore(pool),
    notifier: { notify: async (text) => (notifier ? notifier.notify(text) : 0) },
    onError: warn,
  });
  await gaps.init();
  const anomalies = new AnomalyDetector(demoFromConfig(cfg).anomaly); // DEMO values, see domain/demo-config.ts
  await restorePumpStates(pool, anomalies);
  const tracker = new CommandTracker({
    ackTimeoutMs: 10_000,
    maxAttempts: 3,
    maxDurationS: cfg.MAX_MANUAL_S,
    firstId: Math.floor(Date.now() / 1000), // keeps ids increasing across restarts
  });
  let publish: (topic: string, payload: string) => Promise<void> = async () => {
    throw new Error('broker not connected');
  };
  const dispatcher = new CommandDispatcher({
    tracker,
    publish: (topic, payload) => publish(topic, payload),
    audit: log,
    now: () => Date.now(),
    onAlert: (c) => void alerts.apply([actionForExpiredCommand(c)]),
    waterGuard: pgWaterGuard(pool, cfg.UTC_OFFSET_MIN, () => Date.now(), cfg.GAP_CAP_S),
    onError: (err) => console.warn('dispatcher error:', err instanceof Error ? err.message : err),
  });
  const telegram = createTelegram(cfg, {
    zones: pgZones(pool),
    activeAlerts: () => alerts.active().map((a) => ({ text: `${a.key.type} ${a.key.deviceId}${a.key.zoneId === null ? '' : ` zona ${a.key.zoneId}`}: ${a.message}` })),
    offlineDevices: pgOfflineDevices(pool, cfg.SAMPLE_INTERVAL_S * 1000, () => Date.now()),
    requestPump: async (input, actor) => {
      const r = await dispatcher.request(input, actor);
      return r.ok ? { ok: true, id: r.command.id } : { ok: false, error: r.error };
    },
    ackAlert: (id, by) => alerts.acknowledge(id, by) !== null,
    clearFault: async (zoneId, by) => {
      const r = await commandPort(pool, dispatcher)(zoneId, { action: 'clear-fault' }, by);
      return r.ok ? { ok: true, id: r.id } : { ok: false, error: r.error };
    },
    onError: warn,
  });
  notifier = telegram?.notifier ?? null;
  telegram?.bot.start();
  // operator API (Bearer tokens, roles, audit, brute-force limit); replaces the healthz-only app
  app = buildApiApp({
    tokens: new TokenStore(pool),
    limiter: new FailureLimiter({ maxFailures: 10, windowMs: 10 * 60_000, lockMs: 15 * 60_000, now: () => Date.now() }),
    maxManualS: cfg.MAX_MANUAL_S,
    audit: auditPort(pool),
    zones: zonesPort(pool),
    alerts: alertsPort(alerts),
    command: commandPort(pool, dispatcher),
  });
  const client = startSubscriber({
    url: cfg.MQTT_URL,
    username: cfg.MQTT_USERNAME,
    password: cfg.MQTT_PASSWORD,
    caFile: cfg.MQTT_CA_FILE,
    onMessage: async (topic, payload) => {
      const result = await routeMessage(topic, payload, { readings: new PgReadingStore(pool), pumpLog: log, dispatcher, now: () => Date.now(), alerts, gaps, anomalies, criticalMoisturePct: cfg.CRITICAL_MOISTURE_PCT });
      if (result !== 'stored' && result !== 'duplicate' && result !== 'event-stored' && result !== 'ack-applied') {
        console.warn(`ingest ${result}: ${topic}`);
      }
    },
  });
  publish = async (topic, payload) => {
    await client.publishAsync(topic, payload, { qos: 1 });
  };
  setInterval(() => void dispatcher.tick(), 2000).unref();
  // server-side automatic irrigation (zones in mode 'auto') and schedules; see auto/controller.ts
  const auto = new AutoIrrigation({
    pool, tracker, request: (i, a) => dispatcher.request(i, a), now: () => Date.now(), offsetMin: cfg.UTC_OFFSET_MIN,
    freshMaxAgeMs: cfg.SAMPLE_INTERVAL_S * 3 * 1000, onError: warn,
  });
  await auto.init();
  setInterval(() => void auto.tick().catch(warn), 5000).unref();
  setInterval(() => void auto.tickSchedules().catch(warn), 30_000).unref();
  setInterval(() => void alerts.tick().catch(warn), 10_000).unref();
  // daily summaries, then raw-data retention (see maintenance/retention.ts)
  const maintain = () =>
    runMaintenance(pool, { now: Date.now(), offsetMin: cfg.UTC_OFFSET_MIN, rawRetentionDays: cfg.RAW_RETENTION_DAYS, gapCapS: cfg.GAP_CAP_S })
      .then((r) => { if (r.pruned > 0) console.log(`maintenance: summarised ${r.rolledUp} day rows, removed ${r.pruned} raw readings`); })
      .catch(warn);
  void maintain();
  setInterval(() => void maintain(), 60 * 60_000).unref();
  setInterval(() => void sweepOffline(pool, alerts, cfg.SAMPLE_INTERVAL_S * 1000, () => Date.now()).catch(warn), 30_000).unref();
} else {
  console.warn('MQTT_URL or DATABASE_URL not set: ingest disabled');
}

await app.listen({ port: cfg.PORT, host: cfg.HOST });
console.log(`siramin-backend listening on ${cfg.HOST}:${cfg.PORT}`);
