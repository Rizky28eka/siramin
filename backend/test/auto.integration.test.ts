import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AutoIrrigation } from '../src/auto/controller.js';
import { CommandDispatcher } from '../src/commands/dispatcher.js';
import { pgWaterGuard } from '../src/commands/water.js';
import { CommandTracker } from '../src/domain/command-tracker.js';
import { PgPumpLog } from '../src/ingest/pump-log.js';

// Needs a reachable PostgreSQL (TEST_ADMIN_URL). Own throwaway database. Skipped when absent.
const adminUrl = process.env.TEST_ADMIN_URL ?? 'postgres://localhost:5432/postgres';
const dbName = `siramin_auto_${process.pid}`;
let pgUp: boolean;
try {
  const c = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 1500 });
  await c.connect();
  await c.end();
  pgUp = true;
} catch {
  pgUp = false;
}

// A fake clock on today's local day (UTC+7). audit_log.ts uses the database's real now(), so the fake
// clock must share its local day or "restored from the audit log" cannot hold on any other date.
const localToday = (h: number, m: number, sec: number) => {
  const dayMs = 86_400_000;
  const localMidnightUtc = Math.floor((Date.now() + 420 * 60_000) / dayMs) * dayMs - 420 * 60_000;
  return localMidnightUtc + ((h * 60 + m) * 60 + sec) * 1000;
};

describe.skipIf(!pgUp)('automatic irrigation: the server decides, through the same guarded path as operators', () => {
  let pool: pg.Pool;
  const sent: Array<{ topic: string; payload: string }> = [];

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const u = new URL(adminUrl);
    u.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: u.toString() });
    const ddl = readFileSync(new URL('../../infra/timescale/001_schema.sql', import.meta.url), 'utf8')
      .split('\n').filter((l) => !/timescaledb|create_hypertable/i.test(l)).join('\n');
    await pool.query(ddl);
    await pool.query("INSERT INTO device (id, name) VALUES ('node-1', 'N1')");
    const zone = (id: number, mode: string) =>
      pool.query("INSERT INTO zone (id, device_id, name, mode, max_run_s, min_rest_s) VALUES ($1, 'node-1', $2, $3, 300, 600)", [id, `Z${id}`, mode]);
    await zone(1, 'auto');
    await zone(2, 'manual');
    await zone(3, 'auto');
    await zone(4, 'auto');
    await zone(5, 'auto');
  });

  afterAll(async () => {
    await pool?.end();
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  function rig(nowFn: () => number = () => Date.now()) {
    const tracker = new CommandTracker({ ackTimeoutMs: 600_000, maxAttempts: 3, maxDurationS: 3600, firstId: 100 });
    const log = new PgPumpLog(pool);
    const dispatcher = new CommandDispatcher({
      tracker,
      publish: async (topic, payload) => { sent.push({ topic, payload }); },
      audit: log,
      now: nowFn,
      onAlert: () => undefined,
      waterGuard: pgWaterGuard(pool, 420),
    });
    const auto = new AutoIrrigation({
      pool, tracker, request: (i, a) => dispatcher.request(i, a), now: nowFn, offsetMin: 420,
      freshMaxAgeMs: 3 * 60_000, onError: (e) => { throw e; },
    });
    return { tracker, dispatcher, auto };
  }
  const reading = (zone: number, moisture: number, secondsAgo = 5, seq = Math.floor(Math.random() * 1e9)) =>
    pool.query(
      "INSERT INTO reading (device_id, zone_id, ts, seq, moisture_pct, flow_lpm) VALUES ('node-1', $1, now() - make_interval(secs => $2), $3, $4, 0)",
      [zone, secondsAgo, seq, moisture]);
  const event = (zone: number, kind: string, reason: string) =>
    pool.query("INSERT INTO pump_event (zone_id, ts, kind, reason) VALUES ($1, now(), $2, $3)", [zone, kind, reason]);
  const topicsFor = (zone: number) => sent.filter((m) => m.topic.endsWith(`/zone/${zone}/pump`) || m.topic.includes(`zone/${zone}/pump`));

  it('starts a dry zone for the configured run, once: a second decision waits for the first command', async () => {
    const { auto } = rig();
    await reading(1, 20);
    await auto.tick();
    const cmds = topicsFor(1);
    expect(cmds).toHaveLength(1);
    expect(JSON.parse(cmds[0]!.payload)).toMatchObject({ action: 'on', durationS: 300 });
    await auto.tick();
    expect(topicsFor(1)).toHaveLength(1);
    expect(auto.lastDecisions().find((d) => d.zoneId === 1)).toMatchObject({ action: 'none' });
    const audit = await pool.query("SELECT actor FROM audit_log WHERE detail->>'zoneId' = '1' OR actor = 'auto:zone-1'");
    expect(audit.rows.some((r) => r.actor === 'auto:zone-1')).toBe(true);
  });

  it('stops the run once moisture reaches the upper threshold, when the node has confirmed the start', async () => {
    const { auto, tracker } = rig();
    // the node acknowledges the start from the previous test's command
    const c = tracker.list('delivered').concat(tracker.list('requested')).find((x) => x.zoneId === 1);
    if (c) tracker.onAck('node-1', 1, { id: c.id, status: 'accepted' });
    await event(1, 'start', 'rule');
    await reading(1, 50, 2);
    await auto.tick();
    expect(JSON.parse(topicsFor(1).at(-1)!.payload)).toEqual({ id: expect.any(Number), action: 'off' });
  });

  it('a zone in manual mode is never started by the server', async () => {
    const { auto } = rig();
    await reading(2, 5);
    await auto.tick();
    expect(topicsFor(2)).toHaveLength(0);
    expect(auto.lastDecisions().find((d) => d.zoneId === 2)?.reason).toMatch(/mode/);
  });

  it('stale data never starts a pump: a reading older than the freshness limit is ignored', async () => {
    const { auto } = rig();
    await reading(3, 5, 3600);                 // one hour old
    await auto.tick();
    expect(topicsFor(3)).toHaveLength(0);
    expect(auto.lastDecisions().find((d) => d.zoneId === 3)?.reason).toMatch(/terlalu lama/);
  });

  it('a latched fault blocks automatic starts until the node reports the fault cleared', async () => {
    const { auto } = rig();
    await event(4, 'fault', 'no-flow');
    await reading(4, 20);
    await auto.tick();
    expect(topicsFor(4)).toHaveLength(0);
    await event(4, 'manual', 'fault-cleared');
    await reading(4, 20, 1);
    await auto.tick();
    expect(topicsFor(4)).toHaveLength(1);
  });

  it('schedules run once per local day; an "only when dry" schedule is skipped when the soil is wet', async () => {
    const fixed = localToday(10, 0, 30);
    const { auto } = rig(() => fixed);
    await auto.init();
    await pool.query("INSERT INTO schedule (zone_id, at_local, duration_s, only_if_dry) VALUES (5, '10:00', 120, false), (5, '10:00', 60, true)");
    await pool.query("UPDATE reading SET moisture_pct = 60 WHERE zone_id = 5");   // wet soil, fresh-ish
    await reading(5, 60, 2);
    const first = await auto.tickSchedules();
    expect(first.map((r) => r.ran).sort()).toEqual([false, true]);
    expect(first.find((r) => !r.ran)?.reason).toMatch(/belum perlu/);
    const second = await auto.tickSchedules();
    expect(second).toEqual([]);                                  // already decided for today
  });

  it('after a restart the schedule is not run again today (restored from the audit log)', async () => {
    const fixed = localToday(10, 5, 0);
    const { auto } = rig(() => fixed);
    await auto.init();
    expect(await auto.tickSchedules()).toEqual([]);
  });
});
