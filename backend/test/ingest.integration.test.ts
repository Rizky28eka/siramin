import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { Aedes } from 'aedes';
import mqtt, { type MqttClient } from 'mqtt';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GapTracker, PgGapStore } from '../src/gaps/tracker.js';
import { AnomalyDetector, DEFAULT_ANOMALY_CONFIG } from '../src/domain/anomaly.js';
import { restorePumpStates } from '../src/anomaly/restore.js';
import { PgAlertStore } from '../src/alerts/pg-store.js';
import { actionForExpiredCommand } from '../src/alerts/rules.js';
import { AlertService } from '../src/alerts/service.js';
import { sweepOffline } from '../src/alerts/sweep.js';
import { CommandDispatcher } from '../src/commands/dispatcher.js';
import { pgWaterGuard } from '../src/commands/water.js';
import { CommandTracker } from '../src/domain/command-tracker.js';
import { pgOfflineDevices, pgZones } from '../src/telegram/status.js';
import { dailyLitres } from '../src/reports/water-sql.js';
import { buildWaterReport, writeReportFile } from '../src/reports/water-report.js';
import { readBack, tempDir } from './report.test.js';
import { PgPumpLog } from '../src/ingest/pump-log.js';
import { routeMessage, type RouterDeps } from '../src/ingest/router.js';
import { PgReadingStore } from '../src/ingest/store.js';
import { startSubscriber } from '../src/ingest/subscriber.js';

// Needs a reachable PostgreSQL (TEST_ADMIN_URL, default local). Skipped when absent.
// Uses a throwaway database; TimescaleDB is not required (hypertable statements are stripped).
const adminUrl = process.env.TEST_ADMIN_URL ?? 'postgres://localhost:5432/postgres';
const dbName = `siramin_test_${process.pid}`;

let pgUp: boolean;
try {
  const c = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 1500 });
  await c.connect();
  await c.end();
  pgUp = true;
} catch {
  pgUp = false;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(25);
  }
  return false;
}

describe.skipIf(!pgUp)('MQTT ingest and pump commands against a local broker and PostgreSQL', () => {
  let pool: pg.Pool;
  let aedes: Aedes;
  let netServer: ReturnType<typeof createServer>;
  let url: string;
  const clients: MqttClient[] = [];
  const perTest: MqttClient[] = [];

  // Every test starts and ends with its own backend client, so one test's backend never
  // also receives (and double-stores) another test's messages.
  afterEach(async () => {
    for (const c of perTest.splice(0)) await c.endAsync(true).catch(() => undefined);
  });

  const connect = async (id?: string) => {
    const c = mqtt.connect(url, id ? { clientId: id } : {});
    perTest.push(c);
    await new Promise<void>((r) => c.once('connect', () => r()));
    return c;
  };

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const u = new URL(adminUrl);
    u.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: u.toString() });
    const ddl = readFileSync(new URL('../../infra/timescale/001_schema.sql', import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => !/timescaledb|create_hypertable/i.test(l))
      .join('\n');
    await pool.query(ddl);
    await pool.query("INSERT INTO device (id, name) VALUES ('node-1', 'Node 1')");
    await pool.query("INSERT INTO zone (id, device_id, name, daily_cap_l) VALUES (1, 'node-1', 'Kebun A', 10)");
    await pool.query("INSERT INTO zone (id, device_id, name) VALUES (2, 'node-1', 'Kebun B')");

    aedes = await Aedes.createBroker();
    netServer = createServer(aedes.handle);
    await new Promise<void>((r) => netServer.listen(0, '127.0.0.1', r));
    url = `mqtt://127.0.0.1:${(netServer.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    for (const c of clients) await c.endAsync(true).catch(() => undefined);
    await pool?.end();
    netServer?.close();
    await new Promise<void>((r) => (aedes ? aedes.close(() => r()) : r()));
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  async function wire(opts: { ackTimeoutMs?: number; maxAttempts?: number } = {}) {
    const log = new PgPumpLog(pool);
    const tracker = new CommandTracker({ ackTimeoutMs: opts.ackTimeoutMs ?? 10_000, maxAttempts: opts.maxAttempts ?? 3, maxDurationS: 300, firstId: 9000 });
    const sent: string[] = [];
    const alerts = new AlertService({
      config: { repeatIntervalMs: 30 * 60_000, utcOffsetMin: 0, summaryHour: null },
      store: new PgAlertStore(pool),
      notifier: { notify: async (t) => (sent.push(t), 1) },
      now: () => Date.now(),
      onError: (e) => { throw e; },
    });
    await alerts.init();
    let publisher: MqttClient | undefined = undefined;
    const dispatcher = new CommandDispatcher({
      tracker,
      publish: async (t, p) => {
        if (!publisher) throw new Error('not connected');
        await publisher.publishAsync(t, p, { qos: 1 });
      },
      audit: log,
      now: () => Date.now(),
      onAlert: (c) => void alerts.apply([actionForExpiredCommand(c)]),
      waterGuard: pgWaterGuard(pool),
    });
    const deps: RouterDeps = { readings: new PgReadingStore(pool), pumpLog: log, dispatcher, now: () => Date.now(), alerts, criticalMoisturePct: 15 };
    const results: string[] = [];
    const sub = startSubscriber({
      url,
      clientId: `backend-${Math.random().toString(36).slice(2)}`,
      onMessage: async (t, p) => results.push(await routeMessage(t, p, deps)),
    });
    perTest.push(sub);
    publisher = sub;
    await new Promise<void>((r) => sub.once('connect', () => r()));
    await sleep(100); // let the subscription settle
    return { sub, tracker, dispatcher, results, alerts, sent };
  }

  it('stores a valid reading, ignores a duplicate and rejects an invalid one', async () => {
    const { results } = await wire();
    const pub = await connect();
    const topic = 'siramin/node-1/zone/2/reading';
    const good = { seq: 7, ts: 1_700_000_000, moisturePct: 41.5, tempC: 24.2, humidityPct: 63, flowLpm: 0, tankEmpty: false };
    await pub.publishAsync(topic, JSON.stringify(good), { qos: 1 });
    await pub.publishAsync(topic, JSON.stringify(good), { qos: 1 });
    await pub.publishAsync(topic, JSON.stringify({ ...good, seq: 8, moisturePct: 250 }), { qos: 1 });
    expect(await until(() => results.length >= 3)).toBe(true);
    expect([...results].sort()).toEqual(['duplicate', 'invalid', 'stored']);
    const { rows } = await pool.query('SELECT device_id, zone_id, seq, moisture_pct FROM reading WHERE zone_id = 2');
    expect(rows).toEqual([{ device_id: 'node-1', zone_id: 2, seq: '7', moisture_pct: 41.5 }]);
    // a reading proves the device is alive
    const dev = await pool.query("SELECT state, last_seen_at IS NOT NULL AS seen FROM device WHERE id = 'node-1'");
    expect(dev.rows).toEqual([{ state: 'active', seen: true }]);
  });

  it('writes a pump event published by a node into pump_event', async () => {
    const { results } = await wire();
    const node = await connect();
    await node.publishAsync('siramin/node-1/zone/2/event', JSON.stringify({ ts: 1_700_000_500, kind: 'fault', reason: 'no-flow' }), { qos: 1 });
    expect(await until(() => results.includes('event-stored'))).toBe(true);
    const { rows } = await pool.query("SELECT zone_id, kind, reason, extract(epoch FROM ts)::int AS ts FROM pump_event WHERE zone_id = 2");
    expect(rows).toEqual([{ zone_id: 2, kind: 'fault', reason: 'no-flow', ts: 1_700_000_500 }]);
  });

  it('delivers a command to the node, takes its ack and audits both steps', async () => {
    const { tracker, dispatcher, results } = await wire();
    // A stand-in for the firmware: reads the command topic, answers on the ack topic.
    const node = await connect();
    const received: unknown[] = [];
    node.on('message', (t, p) => {
      const cmd = JSON.parse(p.toString());
      received.push({ t, cmd });
      void node.publishAsync('siramin/node-1/zone/2/ack', JSON.stringify({ id: cmd.id, status: 'accepted' }), { qos: 1 });
    });
    await node.subscribeAsync('siramin/node-1/cmd/zone/2/pump', { qos: 1 });

    const res = await dispatcher.request({ deviceId: 'node-1', zoneId: 2, action: 'on', durationS: 90 }, 'operator:ani');
    expect(res.ok).toBe(true);
    expect(await until(() => tracker.get(9000)?.state === 'acknowledged')).toBe(true);
    expect(received).toEqual([{ t: 'siramin/node-1/cmd/zone/2/pump', cmd: { id: 9000, action: 'on', durationS: 90 } }]);
    expect(results).toContain('ack-applied');
    const { rows } = await pool.query("SELECT actor, action FROM audit_log WHERE detail->>'id' = '9000' ORDER BY id");
    expect(rows).toEqual([
      { actor: 'operator:ani', action: 'pump.command.request' },
      { actor: 'node-1', action: 'pump.command.acknowledged' },
    ]);
  });

  it('refuses "on" once the zone has used its daily water cap, from real readings', async () => {
    const { dispatcher } = await wire();
    // zone 1 cap is 10 L. Eight readings a minute apart at 2 L/min = 14 L today.
    await pool.query(
      `INSERT INTO reading (device_id, zone_id, ts, seq, flow_lpm)
       SELECT 'node-1', 1, (date_trunc('day', now() AT TIME ZONE 'UTC') + (g || ' minutes')::interval) AT TIME ZONE 'UTC', g, 2 FROM generate_series(1, 8) g`,
    );
    const used = await pgWaterGuard(pool)(1);
    expect(used.capL).toBe(10);
    expect(used.usedL).toBeCloseTo(14, 1);
    const res = await dispatcher.request({ deviceId: 'node-1', zoneId: 1, action: 'on', durationS: 60 }, 'operator:ani');
    expect(res).toMatchObject({ ok: false });
    const off = await dispatcher.request({ deviceId: 'node-1', zoneId: 1, action: 'off' }, 'operator:ani');
    expect(off.ok).toBe(true);
    const { rows } = await pool.query("SELECT action FROM audit_log WHERE action = 'pump.command.refused'");
    expect(rows.length).toBeGreaterThanOrEqual(1);
    // a zone with no cap is never refused
    expect((await pgWaterGuard(pool)(2)).capL).toBeNull();
  });

  it('reports zone status and offline devices from the database for the Telegram bot', async () => {
    await pool.query("INSERT INTO pump_event (zone_id, ts, kind, reason) VALUES (2, now() - interval '1 hour', 'start', 'rule'), (2, now() - interval '50 minutes', 'stop', 'rule')");
    const zs = await pgZones(pool)();
    const b = zs.find((z) => z.id === 2)!;
    expect(b).toMatchObject({ name: 'Kebun B', deviceId: 'node-1', moisturePct: 41.5, pump: 'idle' });
    expect(typeof b.lastReadingAt).toBe('number');
    expect(zs.find((z) => z.id === 1)).toMatchObject({ flowLpm: 2 });
    // node-1 was just seen; with a tiny interval and a clock 10 minutes ahead it counts as offline
    expect(await pgOfflineDevices(pool, 60_000, () => Date.now())()).toEqual([]);
    expect(await pgOfflineDevices(pool, 60_000, () => Date.now() + 10 * 60_000)()).toEqual(['node-1']);
  });

  const alertRows = async (type: string, zone?: number) =>
    (
      await pool.query(
        'SELECT id, status, severity, zone_id, notified_count FROM alert WHERE type = $1 AND ($2::int IS NULL OR zone_id = $2) ORDER BY id',
        [type, zone ?? null],
      )
    ).rows;

  it('turns a node fault event into a stored alert and a notification, and survives a restart', async () => {
    const { alerts, sent } = await wire();
    const node = await connect();
    await node.publishAsync('siramin/node-1/zone/1/event', JSON.stringify({ kind: 'fault', reason: 'tank-empty' }), { qos: 1 });
    expect(await until(async () => (await alertRows('tank-empty')).length === 1)).toBe(true);
    await alerts.flush();
    expect(await alertRows('tank-empty')).toMatchObject([{ status: 'raised', severity: 'critical', zone_id: 1, notified_count: 1 }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('KRITIS');
    expect(sent[0]).toContain('node-1 zona 1');

    // the same fault again does not message again
    await node.publishAsync('siramin/node-1/zone/1/event', JSON.stringify({ kind: 'fault', reason: 'tank-empty' }), { qos: 1 });
    await sleep(200);
    expect(sent).toHaveLength(1);

    // a restarted server reloads the active alert and keeps numbering
    const again = new AlertService({
      config: { repeatIntervalMs: 30 * 60_000, utcOffsetMin: 0, summaryHour: null },
      store: new PgAlertStore(pool),
      notifier: null,
      now: () => Date.now(),
      onError: (e) => { throw e; },
    });
    await again.init();
    expect(again.active().map((a) => a.key.type)).toContain('tank-empty');
  });

  it('raises critical moisture from a fresh reading, clears it with margin, and ignores a replayed old reading', async () => {
    const { sent } = await wire();
    const node = await connect();
    const t = 'siramin/node-1/zone/1/reading';
    const base = { tempC: 25, humidityPct: 60, flowLpm: 0, tankEmpty: false };
    const nowS = () => Math.floor(Date.now() / 1000);
    await node.publishAsync(t, JSON.stringify({ ...base, seq: 100, ts: nowS(), moisturePct: 10 }), { qos: 1 });
    expect(await until(async () => (await alertRows('critical-moisture')).length === 1)).toBe(true);
    expect(sent.at(-1)).toContain('PERINGATAN');
    await node.publishAsync(t, JSON.stringify({ ...base, seq: 101, ts: nowS(), moisturePct: 30 }), { qos: 1 });
    expect(await until(async () => (await alertRows('critical-moisture'))[0]?.status === 'resolved')).toBe(true);
    // an hour-old reading (as a buffered replay would be) must not raise anything
    await node.publishAsync(t, JSON.stringify({ ...base, seq: 102, ts: nowS() - 3600, moisturePct: 5 }), { qos: 1 });
    await sleep(300);
    expect(await alertRows('critical-moisture')).toHaveLength(1);
  });

  it('raises an alert when a command is never acknowledged and clears it when the node finally answers', async () => {
    const { dispatcher, tracker, alerts } = await wire({ ackTimeoutMs: 80, maxAttempts: 1 });
    const node = await connect(); // a node that hears nothing: it never subscribed
    const res = await dispatcher.request({ deviceId: 'node-1', zoneId: 2, action: 'on', durationS: 30 }, 'operator:ani');
    expect(res.ok).toBe(true);
    const id = res.ok ? res.command.id : -1;
    await sleep(150);
    await dispatcher.tick();
    expect(tracker.get(id)?.state).toBe('expired');
    expect(await until(async () => (await alertRows('command-unacknowledged')).length === 1)).toBe(true);
    await node.publishAsync('siramin/node-1/zone/2/ack', JSON.stringify({ id, status: 'accepted' }), { qos: 1 });
    expect(await until(async () => (await alertRows('command-unacknowledged'))[0]?.status === 'resolved')).toBe(true);
    await alerts.flush();
  });

  it('marks a silent device offline with an alert and brings it back when it reports again', async () => {
    const { alerts, sent } = await wire();
    await pool.query("INSERT INTO device (id, name, state, last_seen_at) VALUES ('node-off', 'Silent', 'active', now() - interval '10 minutes')");
    const offline = await sweepOffline(pool, alerts, 60_000, () => Date.now());
    expect(offline).toEqual(['node-off']);
    await alerts.flush();
    expect((await pool.query("SELECT state FROM device WHERE id = 'node-off'")).rows).toEqual([{ state: 'offline' }]);
    expect((await alertRows('device-offline')).at(-1)).toMatchObject({ status: 'raised', severity: 'warning' });
    expect(sent.at(-1)).toContain('node-off');

    const node = await connect();
    await node.publishAsync('siramin/node-off/zone/3/reading', JSON.stringify({ seq: 1, ts: Math.floor(Date.now() / 1000), moisturePct: 40, tempC: 25, humidityPct: 60, flowLpm: 0, tankEmpty: false }), { qos: 1 });
    expect(await until(async () => (await pool.query("SELECT state FROM device WHERE id = 'node-off'")).rows[0]?.state === 'active')).toBe(true);
    expect(await until(async () => (await alertRows('device-offline')).at(-1)?.status === 'resolved')).toBe(true);
  });

  it('an operator clears a latched fault end to end: command, node answer, alert closed', async () => {
    const { dispatcher, alerts, sent } = await wire();
    const node = await connect();
    // 1. the node latches a no-flow fault
    await node.publishAsync('siramin/node-1/zone/3/event', JSON.stringify({ kind: 'fault', reason: 'no-flow' }), { qos: 1 });
    expect(await until(async () => (await alertRows('no-flow', 3)).length === 1)).toBe(true);
    expect((await alertRows('no-flow', 3))[0]).toMatchObject({ status: 'raised', zone_id: 3 });
    // 2. a stand-in for the firmware: it accepts clear-fault, answers, and reports the event
    const seen: unknown[] = [];
    node.on('message', (_t, p) => {
      const cmd = JSON.parse(p.toString());
      seen.push(cmd);
      void node.publishAsync('siramin/node-1/zone/3/ack', JSON.stringify({ id: cmd.id, status: 'accepted' }), { qos: 1 });
      void node.publishAsync('siramin/node-1/zone/3/event', JSON.stringify({ kind: 'manual', reason: 'fault-cleared' }), { qos: 1 });
    });
    await node.subscribeAsync('siramin/node-1/cmd/zone/3/pump', { qos: 1 });
    const res = await dispatcher.request({ deviceId: 'node-1', zoneId: 3, action: 'clear-fault' }, 'owner:budi');
    expect(res.ok).toBe(true);
    // 3. the alert closes, who did it is in the audit log, and the closing message went out
    expect(await until(async () => (await alertRows('no-flow', 3))[0]?.status === 'resolved')).toBe(true);
    await alerts.flush();
    expect(seen).toMatchObject([{ action: 'clear-fault' }]);
    const audit = await pool.query("SELECT actor, action FROM audit_log WHERE detail->>'action' = 'clear-fault' ORDER BY id");
    expect(audit.rows).toEqual([{ actor: 'owner:budi', action: 'pump.command.request' }]);
    expect(sent.some((t) => t.includes('SELESAI'))).toBe(true);
  });

  // Gap tests publish straight through the router (same code path as MQTT) to keep them fast.
  describe('sequence gaps', () => {
    const readingAt = (seq: number, ts: number, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ seq, ts, moisturePct: 40, tempC: 25, humidityPct: 60, flowLpm: 0, tankEmpty: false, ...extra });
    const rowsOf = async (device: string) =>
      (await pool.query('SELECT from_seq, to_seq FROM reading_gap WHERE device_id = $1 ORDER BY from_seq', [device])).rows.map((r) => [Number(r.from_seq), Number(r.to_seq)]);

    function gapRig() {
      const sent: string[] = [];
      const gaps = new GapTracker({ store: new PgGapStore(pool), notifier: { notify: async (t) => (sent.push(t), 1) }, onError: (e) => { throw e; } });
      const readings = new PgReadingStore(pool);
      const dispatcher = new CommandDispatcher({
        tracker: new CommandTracker({ ackTimeoutMs: 10_000, maxAttempts: 3, maxDurationS: 300, firstId: 1 }),
        publish: async () => undefined, audit: new PgPumpLog(pool), now: () => Date.now(), onAlert: () => undefined,
      });
      const deps: RouterDeps = { readings, pumpLog: new PgPumpLog(pool), dispatcher, now: () => Date.now(), gaps };
      const send = (device: string, seq: number, ts: number, extra?: Record<string, unknown>) =>
        routeMessage(`siramin/${device}/zone/1/reading`, readingAt(seq, ts, extra), deps);
      return { gaps, sent, send };
    }

    it('records a missing range once, announces it once, and a late buffered reading fills it', async () => {
      const T = Math.floor(Date.now() / 1000) - 1000;
      const r = gapRig();
      await r.send('node-gap', 1, T + 1);
      await r.send('node-gap', 2, T + 2);
      await r.send('node-gap', 5, T + 5); // 3 and 4 missing
      await r.gaps.flush();
      expect(await rowsOf('node-gap')).toEqual([[3, 4]]);
      expect(r.sent).toHaveLength(1);
      expect(r.sent[0]).toContain('seq 3-4');

      await r.send('node-gap', 3, T + 3); // late, from the buffer: shrinks the gap
      await r.gaps.flush();
      expect(await rowsOf('node-gap')).toEqual([[4, 4]]);
      await r.send('node-gap', 4, T + 4); // last one: the gap is gone
      await r.gaps.flush();
      expect(await rowsOf('node-gap')).toEqual([]);
      expect(r.sent).toHaveLength(1); // filling is not announced
    });

    it('a node restart (counter back to 0, later time) is not reported as a gap', async () => {
      const T = Math.floor(Date.now() / 1000) - 1000;
      const r = gapRig();
      await r.send('node-reset', 40, T + 1);
      await r.send('node-reset', 41, T + 2);
      await r.send('node-reset', 0, T + 100); // restarted with an empty buffer
      await r.send('node-reset', 1, T + 160);
      await r.gaps.flush();
      expect(await rowsOf('node-reset')).toEqual([]);
      expect(r.sent).toHaveLength(0);
    });

    it('after a restart the baseline comes from the database, so old gaps are not reported again', async () => {
      const T = Math.floor(Date.now() / 1000) - 1000;
      const first = gapRig();
      await first.send('node-seed', 1, T + 1);
      await first.send('node-seed', 2, T + 2);
      await first.send('node-seed', 4, T + 4); // gap at 3
      await first.gaps.flush();
      // a new server process
      const second = gapRig();
      await second.gaps.init();
      // the very first reading after the restart jumps: only the stored baseline (4) can reveal 5-7
      await second.send('node-seed', 8, T + 8);
      await second.gaps.flush();
      expect(await rowsOf('node-seed')).toEqual([[3, 3], [5, 7]]);
      expect(second.sent).toHaveLength(1);
      expect(second.sent[0]).toContain('seq 5-7');
      // and the old gap at 3 is not announced again
      expect(second.sent.some((t) => t.includes('seq 3-3'))).toBe(false);
    });
  });

  it('a zone switched off for maintenance refuses "on" from real data, and shows as such in /zones', async () => {
    const { dispatcher } = await wire();
    await pool.query("UPDATE zone SET enabled = false WHERE id = 2");
    try {
      const res = await dispatcher.request({ deviceId: 'node-1', zoneId: 2, action: 'on', durationS: 60 }, 'operator:ani');
      expect(res).toMatchObject({ ok: false });
      const off = await dispatcher.request({ deviceId: 'node-1', zoneId: 2, action: 'off' }, 'operator:ani');
      expect(off.ok).toBe(true);
      const zs = await pgZones(pool)();
      expect(zs.find((z) => z.id === 2)).toMatchObject({ enabled: false });
    } finally {
      await pool.query("UPDATE zone SET enabled = true WHERE id = 2");
    }
  });

  it('litres per local day follow the installation offset; the cap and the report agree on the same day', async () => {
    // zone 9 is used by this test only, so no earlier reading from another test leaks into the window.
    // Offset UTC+7. Two local days, 2026-12-08 and 2026-12-09, 10 readings a minute each, flow 1 L/min,
    // starting at local 10:00.
    await pool.query("INSERT INTO zone (id, device_id, name) VALUES (9, 'node-1', 'Uji laporan') ON CONFLICT (id) DO NOTHING");
    const off = 420;
    const localStart = (day: string) => Date.parse(`${day}T10:00:00Z`) - off * 60_000;
    for (const day of ['2026-12-08', '2026-12-09']) {
      for (let g = 0; g < 10; g++) {
        await pool.query(
          "INSERT INTO reading (device_id, zone_id, ts, seq, flow_lpm) VALUES ('node-1', 9, to_timestamp($1), $2, 1)",
          [(localStart(day) + g * 60_000) / 1000, 100000 + g + (day === '2026-12-09' ? 50 : 0)],
        );
      }
    }
    const days = await dailyLitres(pool, 9, '2026-12-08', '2026-12-09', off);
    expect(days.map((d) => d.day)).toEqual(['2026-12-08', '2026-12-09']);
    // day 1: nine 1-minute intervals at 1 L/min. (The first reading of the series has no previous one.)
    expect(days[0]!.litres).toBeCloseTo(9, 1);
    // day 2: nine 1-minute intervals (9 L) plus the 23-hour outage since day 1's last reading.
    // The rule counts a gap longer than 5 minutes as 5 minutes, so +5 L. It overestimates a
    // real outage; that is the safe side for a water cap, and it is documented in the plan.
    expect(days[1]!.litres).toBeCloseTo(14, 1);

    // the cap for "today" uses the same window and the same rule as the report for that day
    const todayLocal = new Date(Date.now() + off * 60_000).toISOString().slice(0, 10);
    const reportToday = await dailyLitres(pool, 9, todayLocal, todayLocal, off);
    const used = await pgWaterGuard(pool, off)(9);
    expect(used.usedL).toBeCloseTo(reportToday[0]?.litres ?? 0, 6);
  });

  it('the water report has one row per day, leaves a day without readings empty, and writes a readable file', async () => {
    // zone 10: readings on 2026-12-01 and 2026-12-03 (none on the 2nd), 10 readings each, flow 1 L/min, offset UTC+7
    await pool.query("INSERT INTO zone (id, device_id, name) VALUES (10, 'node-1', 'Kebun, \"Utara\"') ON CONFLICT (id) DO NOTHING");
    const off = 420;
    for (const day of ['2026-12-01', '2026-12-03']) {
      const start = Date.parse(`${day}T10:00:00Z`) - off * 60_000;
      for (let g = 0; g < 10; g++) {
        await pool.query(
          "INSERT INTO reading (device_id, zone_id, ts, seq, flow_lpm) VALUES ('node-1', 10, to_timestamp($1), $2, 1)",
          [(start + g * 60_000) / 1000, 200000 + g + (day === '2026-12-03' ? 100 : 0)],
        );
      }
    }
    const r = await buildWaterReport(pool, { zoneId: 10, from: '2026-12-01', to: '2026-12-03', offsetMin: off });
    const lines = r.csv.split('\r\n').filter(Boolean);
    expect(lines[0]).toBe('zone_id,zone_name,day,litres,has_data');
    expect(lines[1]).toBe('10,"Kebun, ""Utara""",2026-12-01,9,1');
    expect(lines[2]).toBe('10,"Kebun, ""Utara""",2026-12-02,,0');       // no readings: empty, not 0
    expect(lines[3]).toBe('10,"Kebun, ""Utara""",2026-12-03,14,1');     // includes the outage rule (+5 L)
    expect(r.summary).toMatchObject({ days: 3, daysWithData: 2, litres: 23 });
    expect(r.summaryText).toContain('2 hari berdata');
    expect(r.summaryText).toContain('dihitung 300 detik');

    const { dir, cleanup } = tempDir();
    try {
      const file = `${dir}/laporan.csv`;
      writeReportFile(file, r.csv);
      const back = readBack(file);
      expect(back.charCodeAt(0)).toBe(0xfeff);             // byte-order mark for spreadsheets
      expect(back.slice(1)).toBe(r.csv);
    } finally {
      cleanup();
    }
  });

  it('a report for a zone that does not exist fails clearly', async () => {
    await expect(buildWaterReport(pool, { zoneId: 999, from: '2026-12-01', to: '2026-12-01', offsetMin: 0 })).rejects.toThrow(/does not exist/);
  });

  describe('anomalies', () => {
    // Like the server: an engine is initialised from the table before it writes, so ids do not collide.
    async function anomalyRig() {
      const sent: string[] = [];
      const alerts = new AlertService({
        config: { repeatIntervalMs: 30 * 60_000, utcOffsetMin: 0, summaryHour: null },
        store: new PgAlertStore(pool),
        notifier: { notify: async (t) => (sent.push(t), 1) },
        now: () => Date.now(),
        onError: (e) => console.error('alert error (test):', e),
      });
      const anomalies = new AnomalyDetector(DEFAULT_ANOMALY_CONFIG);
      const dispatcher = new CommandDispatcher({
        tracker: new CommandTracker({ ackTimeoutMs: 10_000, maxAttempts: 3, maxDurationS: 300, firstId: 1 }),
        publish: async () => undefined, audit: new PgPumpLog(pool), now: () => Date.now(), onAlert: () => undefined,
      });
      await alerts.init();
      const deps: RouterDeps = { readings: new PgReadingStore(pool), pumpLog: new PgPumpLog(pool), dispatcher, now: () => Date.now(), alerts, anomalies, criticalMoisturePct: 15 };
      const reading = (zone: number, seq: number, ts: number, moisturePct: number, flowLpm: number) =>
        routeMessage(`siramin/node-1/zone/${zone}/reading`, JSON.stringify({ seq, ts, moisturePct, tempC: 25, humidityPct: 60, flowLpm, tankEmpty: false }), deps);
      const event = (zone: number, kind: string, ts: number) =>
        routeMessage(`siramin/node-1/zone/${zone}/event`, JSON.stringify({ kind, reason: 'rule', ts }), deps);
      return { alerts, reading, event, sent };
    }

    it('a stuck sensor and a leak are raised as warnings from live readings and pump events', async () => {
      const r = await anomalyRig();
      const T = Math.floor(Date.now() / 1000) - 3600;
      // zone 11: 12 identical moisture readings -> stuck sensor
      for (let i = 1; i <= 12; i++) await r.reading(11, 500 + i, T + i * 60, 41.2, 0);
      await r.alerts.flush();
      const stuck = await pool.query("SELECT status, severity FROM alert WHERE type = 'stuck-sensor' AND zone_id = 11");
      expect(stuck.rows).toEqual([{ status: 'raised', severity: 'warning' }]);

      // zone 11: pump stops (it was idle), then flow with the pump off for 3 readings -> leak
      await r.event(11, 'stop', T + 13 * 60);
      for (let i = 13; i <= 15; i++) await r.reading(11, 500 + i, T + i * 60, i % 2 ? 42 : 43, 2);
      await r.alerts.flush();
      const leak = await pool.query("SELECT status, severity FROM alert WHERE type = 'leak-suspected' AND zone_id = 11");
      expect(leak.rows).toEqual([{ status: 'raised', severity: 'warning' }]);
      expect(r.sent.some((t) => t.includes('kebocoran'))).toBe(true);
    });

    it('the pump state is restored after a restart from the last pump event', async () => {
      await pool.query("INSERT INTO zone (id, device_id, name) VALUES (12, 'node-1', 'Uji pompa') ON CONFLICT (id) DO NOTHING");
      await pool.query("INSERT INTO pump_event (zone_id, ts, kind, reason) VALUES (12, now() - interval '5 minutes', 'start', 'rule')");
      const det = new AnomalyDetector(DEFAULT_ANOMALY_CONFIG);
      await restorePumpStates(pool, det);
      // running pump: flow is expected, so no leak after three readings
      const T = Math.floor(Date.now() / 1000) - 600;
      let acts: ReturnType<AnomalyDetector['observe']> = [];
      for (let i = 0; i < 3; i++) acts = acts.concat(det.observe({ deviceId: 'node-1', zoneId: 12 }, { ts: (T + i * 60) * 1000, moisturePct: 30, flowLpm: 2 }));
      expect(acts.filter((a) => a.type === 'leak-suspected')).toEqual([]);
    });
  });

  it('the report adds a clearly labelled drying estimate from the last 48 hours, and never sets anything', async () => {
    // zone 13 (on_below = 30 by default). Local 2026-12-09 00:00 to 11:30, every 30 minutes:
    // moisture falls 0.5 per sample (1 point per hour) from 40 to 34.
    await pool.query("INSERT INTO zone (id, device_id, name) VALUES (13, 'node-1', 'Uji kering') ON CONFLICT (id) DO NOTHING");
    const off = 420;
    const start = Date.parse('2026-12-09T00:00:00Z') - off * 60_000;
    for (let i = 0; i < 24; i++) {
      await pool.query(
        "INSERT INTO reading (device_id, zone_id, ts, seq, moisture_pct, flow_lpm) VALUES ('node-1', 13, to_timestamp($1), $2, $3, 0)",
        [(start + i * 30 * 60_000) / 1000, 300000 + i, 40 - i * 0.5],
      );
    }
    const r = await buildWaterReport(pool, { zoneId: 13, from: '2026-12-09', to: '2026-12-09', offsetMin: off });
    expect(r.drying.status).toBe('estimate');
    if (r.drying.status !== 'estimate') return;
    expect(r.drying.ratePerHour).toBeCloseTo(-1, 1);
    expect(r.summaryText).toContain('Saran, tidak diterapkan otomatis');
    // the report itself is unchanged by the estimate: CSV stays the daily table
    expect(r.csv.split('\r\n')[0]).toBe('zone_id,zone_name,day,litres,has_data');
    // and nothing was written to the zone: the estimate is advice
    const z = await pool.query('SELECT on_below, enabled FROM zone WHERE id = 13');
    expect(z.rows[0]).toEqual({ on_below: 30, enabled: true });
  });
});
