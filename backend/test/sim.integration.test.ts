import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSimulator, SIM_BIN } from './sim/node-process.js';
import { World, ZONE, type FieldModel } from './sim/world.js';

// End-to-end simulations: the real firmware logic (as a host process) talks to the real server
// (database, dispatcher, auto irrigation, alerts) over an in-memory link that can be cut. Time is
// simulated; a 15-minute scenario runs in seconds. Physical behaviour is a model, not a measurement.

const adminUrl = process.env.TEST_ADMIN_URL ?? 'postgres://localhost:5432/postgres';
const START_MS = Date.UTC(2026, 11, 8, 23, 0, 0); // 06:00 local (UTC+7)

let pgUp = false;
try {
  const c = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 1500 });
  await c.connect();
  await c.end();
  pgUp = true;
} catch {
  pgUp = false;
}
const simReady = pgUp && buildSimulator();
let seq = 0;

async function withWorld(fn: (w: World, pool: pg.Pool) => Promise<void>, zone: { mode?: string; maxRunS?: number; minRestS?: number; cap?: number | null } = {}) {
  const name = `siramin_sim_${process.pid}_${seq++}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: u.toString() });
  try {
    const ddl = readFileSync(new URL('../../infra/timescale/001_schema.sql', import.meta.url), 'utf8')
      .split('\n').filter((l) => !/timescaledb|create_hypertable/i.test(l)).join('\n');
    await pool.query(ddl);
    await pool.query("INSERT INTO device (id, name) VALUES ('node-1', 'Simulated node')");
    await pool.query(
      "INSERT INTO zone (id, device_id, name, mode, on_below, off_above, max_run_s, min_rest_s, daily_cap_l) VALUES ($1, 'node-1', 'Kebun sim', $2, 30, 45, $3, $4, $5)",
      [ZONE, zone.mode ?? 'auto', zone.maxRunS ?? 120, zone.minRestS ?? 60, zone.cap ?? null],
    );
    const w = new World(pool, START_MS);
    await w.startServer();
    try {
      await fn(w, pool);
    } finally {
      await w.close();
    }
  } finally {
    await pool.end();
    const a2 = new pg.Client({ connectionString: adminUrl });
    await a2.connect();
    await a2.query(`DROP DATABASE IF EXISTS ${name}`);
    await a2.end();
  }
}

const run = async (w: World, seconds: number) => {
  for (let i = 0; i < seconds; i++) await w.step();
};
const pumpOn = (w: World) => w.nodeLog.at(-1)?.out.pump === true;
// longest unbroken stretch the pump was on, in seconds
function longestRun(w: World): number {
  let best = 0, cur = 0;
  for (const e of w.nodeLog) {
    cur = e.out.pump ? cur + 1 : 0;
    best = Math.max(best, cur);
  }
  return best;
}
const eventsOf = (w: World, kind: string) => w.nodeLog.flatMap((e) => e.out.published).filter((m) => m.topic === 'event' && m.payload.includes(`"kind":"${kind}"`));
const acksOf = (w: World) => w.nodeLog.flatMap((e) => e.out.published).filter((m) => m.topic === 'ack').map((m) => JSON.parse(m.payload) as { id: number; status: string; reason?: string });
const field = (w: World, patch: Partial<FieldModel>) => Object.assign(w.field, patch);

describe.skipIf(!simReady)('simulated node and server end to end (no hardware)', () => {
  beforeAll(() => {
    if (!simReady) return;
    expect(SIM_BIN).toBeTruthy();
  });
  afterAll(() => undefined);

  it('1. a dry zone is watered by the server; the server stops it at the wet threshold before the timer does', async () => {
    await withWorld(async (w, pool) => {
      field(w, { moisturePct: 25, wetPerMinute: 15, dryPerHour: 0 });
      await w.startServer();
      await run(w, 75); // first sample arms the node and gives the server a fresh reading
      await run(w, 300);
      const req = await pool.query("SELECT detail FROM audit_log WHERE action = 'pump.command.request' AND actor = 'auto:zone-1' ORDER BY id");
      expect(req.rows.map((r) => r.detail.action)).toEqual(['on', 'off']);
      expect(req.rows[0].detail.durationS).toBe(300);
      expect(longestRun(w)).toBeLessThan(300);                       // stopped by the server, not by the timer
      expect(pumpOn(w)).toBe(false);
      expect(w.field.moisturePct).toBeGreaterThanOrEqual(45);
      expect(eventsOf(w, 'start')).toHaveLength(1);
      expect(eventsOf(w, 'stop')).toHaveLength(1);
      expect(acksOf(w).filter((a) => a.status === 'accepted').length).toBeGreaterThanOrEqual(2);
    }, { maxRunS: 300 });
  });

  it('2. when the server goes silent after a start, the node stops at the expiry and never restarts by itself', async () => {
    await withWorld(async (w) => {
      field(w, { moisturePct: 25, wetPerMinute: 1 });
      await w.startServer();
      await run(w, 65);                                              // armed
      w.sendCommand({ id: 5000, action: 'on', durationS: 60 });
      await run(w, 2);
      w.link = false;                                                // the broker link is gone for good
      await run(w, 400);
      expect(longestRun(w)).toBeLessThanOrEqual(61);
      expect(pumpOn(w)).toBe(false);
      expect(eventsOf(w, 'start')).toHaveLength(1);
    }, { mode: 'manual' });
  });

  it('3. a server restart during a run neither extends the run nor lets anything start while it is down', async () => {
    await withWorld(async (w, pool) => {
      field(w, { moisturePct: 25, wetPerMinute: 1 });
      await w.startServer();
      await run(w, 65);
      await run(w, 10);                                              // the server starts a run
      expect(pumpOn(w)).toBe(true);
      w.serverDown.value = true;                                     // the server process is gone
      await run(w, 150);
      expect(longestRun(w)).toBeLessThanOrEqual(121);
      expect(pumpOn(w)).toBe(false);
      const during = await pool.query("SELECT count(*) AS n FROM audit_log WHERE action = 'pump.command.request' AND ts > now() - interval '1 hour'");
      expect(Number(during.rows[0].n)).toBeGreaterThanOrEqual(1);
      w.serverDown.value = false;
      await w.restartServer();
      await run(w, 60);
      expect(longestRun(w)).toBeLessThanOrEqual(121);
    });
  });

  it('4. the tank empties during a run: the pump stops within a second, a latched fault blocks new runs, and clearing waits for a refill', async () => {
    await withWorld(async (w, pool) => {
      field(w, { moisturePct: 25, wetPerMinute: 1 });
      await w.startServer();
      await run(w, 70);
      await run(w, 10);
      expect(pumpOn(w)).toBe(true);
      field(w, { tankEmpty: true });
      await w.step();
      expect(pumpOn(w)).toBe(false);
      expect(eventsOf(w, 'fault').some((m) => m.payload.includes('tank-empty'))).toBe(true);
      await run(w, 200);                                             // dry-looking soil, but the fault holds
      expect(pumpOn(w)).toBe(false);
      const alerts = await pool.query("SELECT status FROM alert WHERE type = 'tank-empty' AND zone_id = 1");
      expect(alerts.rows[0]).toEqual({ status: 'raised' });
      // operator tries to clear while the tank is still empty: refused, cause still there
      w.sendCommand({ id: 6000, action: 'clear-fault' });
      await run(w, 2);
      expect(acksOf(w).find((a) => a.id === 6000)).toMatchObject({ status: 'rejected', reason: 'tank-empty' });
      field(w, { tankEmpty: false });
      w.sendCommand({ id: 6001, action: 'clear-fault' });
      await run(w, 3);
      expect(acksOf(w).find((a) => a.id === 6001)).toMatchObject({ status: 'accepted' });
      expect(eventsOf(w, 'manual').some((m) => m.payload.includes('fault-cleared'))).toBe(true);
      await w.server.flush();
      const after = await pool.query("SELECT status FROM alert WHERE type = 'tank-empty' AND zone_id = 1");
      expect(after.rows[0]).toEqual({ status: 'resolved' });
    });
  });

  it('5. a blocked line: the pump runs without flow and is stopped with a no-flow fault after the grace period', async () => {
    await withWorld(async (w, pool) => {
      field(w, { moisturePct: 25, wetPerMinute: 1, lineOpen: false });
      await w.startServer();
      await run(w, 70);
      await run(w, 60);
      const starts = eventsOf(w, 'start').length;
      expect(starts).toBe(1);
      expect(longestRun(w)).toBeLessThanOrEqual(20);                 // 15 s grace, then stopped
      expect(eventsOf(w, 'fault').some((m) => m.payload.includes('no-flow'))).toBe(true);
      await run(w, 200);
      expect(eventsOf(w, 'start')).toHaveLength(1);                  // latched: no new run
      const alerts = await pool.query("SELECT severity FROM alert WHERE type = 'no-flow' AND zone_id = 1");
      expect(alerts.rows[0]).toEqual({ severity: 'critical' });
    });
  });

  it('6. a sensor that is lost during a run stops the pump; the fault clears only once the sensor reads again', async () => {
    await withWorld(async (w) => {
      field(w, { moisturePct: 25, wetPerMinute: 1 });
      await w.startServer();
      await run(w, 70);
      await run(w, 10);
      expect(pumpOn(w)).toBe(true);
      field(w, { sensor: 'lost' });
      await run(w, 65);                                              // the node samples every 60 s: the next sample sees it
      expect(pumpOn(w)).toBe(false);
      expect(eventsOf(w, 'fault').some((m) => m.payload.includes('sensor-invalid'))).toBe(true);
      w.sendCommand({ id: 7100, action: 'clear-fault' });
      await run(w, 2);
      expect(acksOf(w).find((a) => a.id === 7100)).toMatchObject({ status: 'rejected', reason: 'sensor-invalid' });
      field(w, { sensor: 'ok' });
      await run(w, 65);                                              // trusted again only after the next valid sample
      w.sendCommand({ id: 7101, action: 'clear-fault' });
      await run(w, 2);
      expect(acksOf(w).find((a) => a.id === 7101)).toMatchObject({ status: 'accepted' });
    });
  });

  it('7. after a reboot the pump stays off until a valid reading, and a command before that is refused', async () => {
    await withWorld(async (w) => {
      field(w, { moisturePct: 25, wetPerMinute: 1 });
      await w.startServer();
      await run(w, 65);
      field(w, { sensor: 'lost' });
      w.reboot = true;
      await w.step();
      w.sendCommand({ id: 8000, action: 'on', durationS: 60 });
      await run(w, 5);
      expect(acksOf(w).find((a) => a.id === 8000)).toMatchObject({ status: 'rejected', reason: 'not-armed' });
      expect(pumpOn(w)).toBe(false);
      field(w, { sensor: 'ok' });
      await run(w, 70);                                              // a valid reading arms the node
      w.sendCommand({ id: 8001, action: 'on', durationS: 60 });
      await run(w, 3);
      expect(acksOf(w).find((a) => a.id === 8001)).toMatchObject({ status: 'accepted' });
      expect(pumpOn(w)).toBe(true);
    });
  });

  it('8. a ten-minute loss of the link: readings are kept on the node and arrive in order with their original times', async () => {
    await withWorld(async (w, pool) => {
      field(w, { moisturePct: 40, dryPerHour: 0 });
      await w.startServer();
      await run(w, 65);
      w.link = false;
      await run(w, 600);
      w.link = true;
      await run(w, 150);
      await w.server.flush();
      const rows = (await pool.query('SELECT seq, extract(epoch FROM ts)::bigint AS ts FROM reading WHERE zone_id = 1 ORDER BY ts')).rows;
      const seqs = rows.map((r) => Number(r.seq));
      expect(new Set(seqs).size).toBe(seqs.length);                  // no duplicates
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));         // oldest first
      expect(seqs.at(-1)! - seqs[0]! + 1).toBe(seqs.length);         // nothing missing
      const ts = rows.map((r) => Number(r.ts));
      expect(ts.every((v, i) => i === 0 || v > ts[i - 1]!)).toBe(true);
      const gaps = await pool.query('SELECT count(*) AS n FROM reading_gap');
      expect(Number(gaps.rows[0].n)).toBe(0);
      // the replayed readings were taken during the outage, not when they arrived
      const outageStart = START_MS / 1000 + 65;
      expect(ts.some((v) => v >= outageStart + 60 && v < outageStart + 600)).toBe(true);
    });
  });

  it('9. the node restarts during an outage: unsent readings come back from flash and are sent once the link returns', async () => {
    await withWorld(async (w, pool) => {
      field(w, { moisturePct: 40, dryPerHour: 0 });
      await w.startServer();
      await run(w, 65);
      w.link = false;
      await run(w, 200);
      w.reboot = true;
      await run(w, 150);
      w.link = true;
      await run(w, 150);
      await w.server.flush();
      const rows = (await pool.query('SELECT seq FROM reading WHERE zone_id = 1 ORDER BY seq')).rows.map((r) => Number(r.seq));
      expect(rows.length).toBeGreaterThan(5);
      expect(new Set(rows).size).toBe(rows.length);
      expect(rows.at(-1)! - rows[0]! + 1).toBe(rows.length);         // continuous across the reboot
      expect((await pool.query('SELECT count(*) AS n FROM reading_gap')).rows[0].n).toBe('0');
    });
  });

  it('10. a command that arrives twice runs once; an older command that arrives after a newer one is refused as stale', async () => {
    await withWorld(async (w) => {
      field(w, { moisturePct: 25, wetPerMinute: 1 });
      await w.startServer();
      await run(w, 65);
      w.sendCommand({ id: 7000, action: 'on', durationS: 60 });
      w.sendCommand({ id: 7000, action: 'on', durationS: 60 });     // redelivery
      await run(w, 3);
      expect(eventsOf(w, 'start')).toHaveLength(1);
      const acks7000 = acksOf(w).filter((a) => a.id === 7000);
      expect(acks7000.map((a) => a.status)).toEqual(['accepted', 'accepted']);
      await run(w, 70);                                              // the run ends
      w.sendCommand({ id: 7001, action: 'off' });
      await run(w, 2);
      w.sendCommand({ id: 7000, action: 'on', durationS: 60 });     // old one, delivered late
      await run(w, 3);
      expect(acksOf(w).filter((a) => a.id === 7000).at(-1)).toMatchObject({ status: 'rejected', reason: 'stale' });
      expect(eventsOf(w, 'start')).toHaveLength(1);
      expect(pumpOn(w)).toBe(false);
    });
  });

  it('11. an automatic run is refused once the zone has used its daily water cap', async () => {
    await withWorld(async (w, pool) => {
      field(w, { moisturePct: 25, wetPerMinute: 1, flowLpm: 2 });
      await w.startServer();
      await run(w, 70);
      await run(w, 150);                                             // a run of two minutes at 2 L/min
      expect(eventsOf(w, 'start')).toHaveLength(1);
      await run(w, 200);                                             // rest, then the soil is dry again
      const last = w.server.auto.lastDecisions().find((d) => d.zoneId === 1);
      expect(last).toMatchObject({ action: 'error' });
      expect(last?.reason).toMatch(/daily water cap/);
      expect(eventsOf(w, 'start')).toHaveLength(1);
    }, { cap: 1 });
  });

  it('12. a zone in manual mode is never started by the server, however dry the soil is', async () => {
    await withWorld(async (w) => {
      field(w, { moisturePct: 5, wetPerMinute: 1 });
      await w.startServer();
      await run(w, 300);
      expect(eventsOf(w, 'start')).toHaveLength(0);
      expect(w.server.auto.lastDecisions().find((d) => d.zoneId === 1)?.reason).toMatch(/mode/);
    }, { mode: 'manual' });
  });
});
