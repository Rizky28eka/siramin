import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { Aedes } from 'aedes';
import mqtt, { type MqttClient } from 'mqtt';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CommandDispatcher } from '../src/commands/dispatcher.js';
import { pgWaterGuard } from '../src/commands/water.js';
import { CommandTracker } from '../src/domain/command-tracker.js';
import { pgOfflineDevices, pgZones } from '../src/telegram/status.js';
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

  function wire() {
    const log = new PgPumpLog(pool);
    const tracker = new CommandTracker({ ackTimeoutMs: 10_000, maxAttempts: 3, maxDurationS: 300, firstId: 9000 });
    let publisher: MqttClient | undefined = undefined;
    const dispatcher = new CommandDispatcher({
      tracker,
      publish: async (t, p) => {
        if (!publisher) throw new Error('not connected');
        await publisher.publishAsync(t, p, { qos: 1 });
      },
      audit: log,
      now: () => Date.now(),
      onAlert: () => undefined,
      waterGuard: pgWaterGuard(pool),
    });
    const deps: RouterDeps = { readings: new PgReadingStore(pool), pumpLog: log, dispatcher, now: () => Date.now() };
    const results: string[] = [];
    const sub = startSubscriber({
      url,
      clientId: `backend-${Math.random().toString(36).slice(2)}`,
      onMessage: async (t, p) => results.push(await routeMessage(t, p, deps)),
    });
    perTest.push(sub);
    publisher = sub;
    return { sub, tracker, dispatcher, results };
  }

  it('stores a valid reading, ignores a duplicate and rejects an invalid one', async () => {
    const { sub, results } = wire();
    await new Promise<void>((r) => sub.once('connect', () => r()));
    await sleep(100);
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
    const { sub, results } = wire();
    await new Promise<void>((r) => sub.once('connect', () => r()));
    await sleep(100);
    const node = await connect();
    await node.publishAsync('siramin/node-1/zone/2/event', JSON.stringify({ ts: 1_700_000_500, kind: 'fault', reason: 'no-flow' }), { qos: 1 });
    expect(await until(() => results.includes('event-stored'))).toBe(true);
    const { rows } = await pool.query("SELECT zone_id, kind, reason, extract(epoch FROM ts)::int AS ts FROM pump_event WHERE zone_id = 2");
    expect(rows).toEqual([{ zone_id: 2, kind: 'fault', reason: 'no-flow', ts: 1_700_000_500 }]);
  });

  it('delivers a command to the node, takes its ack and audits both steps', async () => {
    const { sub, tracker, dispatcher, results } = wire();
    await new Promise<void>((r) => sub.once('connect', () => r()));
    await sleep(100);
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
    const { dispatcher } = wire();
    // zone 1 cap is 10 L. Eight readings a minute apart at 2 L/min = 14 L today.
    await pool.query(
      `INSERT INTO reading (device_id, zone_id, ts, seq, flow_lpm)
       SELECT 'node-1', 1, date_trunc('day', now()) + (g || ' minutes')::interval, g, 2 FROM generate_series(1, 8) g`,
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
});
