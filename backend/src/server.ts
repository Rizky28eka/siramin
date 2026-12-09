import pg from 'pg';
import { buildApp } from './app.js';
import { CommandDispatcher } from './commands/dispatcher.js';
import { pgWaterGuard } from './commands/water.js';
import { loadConfig } from './config.js';
import { CommandTracker } from './domain/command-tracker.js';
import { PgPumpLog } from './ingest/pump-log.js';
import { routeMessage } from './ingest/router.js';
import { PgReadingStore } from './ingest/store.js';
import { startSubscriber } from './ingest/subscriber.js';

const cfg = loadConfig();
const app = buildApp();

if (cfg.MQTT_URL && cfg.DATABASE_URL) {
  const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });
  const log = new PgPumpLog(pool);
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
    onAlert: (c) => console.warn(`ALERT: pump command ${c.id} (${c.action}) to ${c.deviceId} zone ${c.zoneId} was never acknowledged`),
    waterGuard: pgWaterGuard(pool),
    onError: (err) => console.warn('dispatcher error:', err instanceof Error ? err.message : err),
  });
  const client = startSubscriber({
    url: cfg.MQTT_URL,
    username: cfg.MQTT_USERNAME,
    password: cfg.MQTT_PASSWORD,
    onMessage: async (topic, payload) => {
      const result = await routeMessage(topic, payload, { readings: new PgReadingStore(pool), pumpLog: log, dispatcher, now: () => Date.now() });
      if (result !== 'stored' && result !== 'duplicate' && result !== 'event-stored' && result !== 'ack-applied') {
        console.warn(`ingest ${result}: ${topic}`);
      }
    },
  });
  publish = async (topic, payload) => {
    await client.publishAsync(topic, payload, { qos: 1 });
  };
  setInterval(() => void dispatcher.tick(), 2000).unref();
} else {
  console.warn('MQTT_URL or DATABASE_URL not set: ingest disabled');
}

await app.listen({ port: cfg.PORT, host: cfg.HOST });
console.log(`siramin-backend listening on ${cfg.HOST}:${cfg.PORT}`);
