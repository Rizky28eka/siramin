import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReadingStore } from '../src/ingest/store.js';
import { startSubscriber } from '../src/ingest/subscriber.js';

// Needs a reachable PostgreSQL (TEST_ADMIN_URL, default local socket/user). Skipped when absent.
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

describe.skipIf(!pgUp)('MQTT ingest against a local broker and PostgreSQL', () => {
  let pool: pg.Pool;
  let aedes: Aedes;
  let netServer: ReturnType<typeof createServer>;
  let port: number;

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

    aedes = await Aedes.createBroker();
    netServer = createServer(aedes.handle);
    await new Promise<void>((r) => netServer.listen(0, '127.0.0.1', r));
    port = (netServer.address() as { port: number }).port;
  });

  afterAll(async () => {
    await pool?.end();
    netServer?.close();
    await new Promise<void>((r) => (aedes ? aedes.close(() => r()) : r()));
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('stores a valid reading, ignores a duplicate and rejects an invalid one', async () => {
    const results: string[] = [];
    const sub = startSubscriber({
      url: `mqtt://127.0.0.1:${port}`,
      store: new PgReadingStore(pool),
      onResult: (_t, r) => results.push(r),
    });
    await new Promise<void>((r) => sub.once('connect', () => r()));
    await new Promise((r) => setTimeout(r, 100)); // let the subscription settle

    const pub = mqtt.connect(`mqtt://127.0.0.1:${port}`);
    await new Promise<void>((r) => pub.once('connect', () => r()));
    const topic = 'siramin/node-1/zone/1/reading';
    const good = { seq: 7, ts: 1_700_000_000, moisturePct: 41.5, tempC: 24.2, humidityPct: 63, flowLpm: 0, tankEmpty: false };
    await pub.publishAsync(topic, JSON.stringify(good), { qos: 1 });
    await pub.publishAsync(topic, JSON.stringify(good), { qos: 1 });
    await pub.publishAsync(topic, JSON.stringify({ ...good, seq: 8, moisturePct: 250 }), { qos: 1 });

    const deadline = Date.now() + 3000;
    while (results.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));

    expect(results.sort()).toEqual(['duplicate', 'invalid', 'stored']);
    const { rows } = await pool.query('SELECT device_id, zone_id, seq, moisture_pct FROM reading');
    expect(rows).toEqual([{ device_id: 'node-1', zone_id: 1, seq: '7', moisture_pct: 41.5 }]);

    await pub.endAsync();
    await sub.endAsync();
  });
});
