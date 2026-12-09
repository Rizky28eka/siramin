import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pruneRaw, rollupDays, runMaintenance } from '../src/maintenance/retention.js';

// Needs a reachable PostgreSQL (TEST_ADMIN_URL). Skipped when absent. Own throwaway database.
const adminUrl = process.env.TEST_ADMIN_URL ?? 'postgres://localhost:5432/postgres';
const dbName = `siramin_ret_${process.pid}`;
let pgUp: boolean;
try {
  const c = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 1500 });
  await c.connect();
  await c.end();
  pgUp = true;
} catch {
  pgUp = false;
}

describe.skipIf(!pgUp)('daily rollup and raw retention', () => {
  let pool: pg.Pool;
  const OFF = 420; // UTC+7
  // local 10:00 on 2026-10-01 is 03:00 UTC
  const localMs = (day: string, hh: number, mm: number) => Date.parse(`${day}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00Z`) - OFF * 60_000;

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
    await pool.query("INSERT INTO device (id, name) VALUES ('node-1', 'N1')");
    await pool.query("INSERT INTO zone (id, device_id, name) VALUES (14, 'node-1', 'Arsip')");
    // 2026-10-01 local: six readings, one minute apart, flow 1 L/min, moisture 30..35
    for (let i = 0; i < 6; i++) {
      await pool.query(
        "INSERT INTO reading (device_id, zone_id, ts, seq, moisture_pct, temp_c, flow_lpm) VALUES ('node-1', 14, to_timestamp($1), $2, $3, 25, 1)",
        [(localMs('2026-10-01', 10, i) / 1000), 1000 + i, 30 + i],
      );
    }
    // 2026-12-08 local: recent, three readings
    for (let i = 0; i < 3; i++) {
      await pool.query(
        "INSERT INTO reading (device_id, zone_id, ts, seq, moisture_pct, temp_c, flow_lpm) VALUES ('node-1', 14, to_timestamp($1), $2, 40, 25, 0)",
        [(localMs('2026-12-08', 9, i) / 1000), 2000 + i],
      );
    }
  });

  afterAll(async () => {
    await pool?.end();
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('the daily summary has the right counts, moisture range, and litres for a local day', async () => {
    await rollupDays(pool, 14, '2026-10-01', '2026-10-01', OFF);
    const { rows } = await pool.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, samples, moisture_min, moisture_max, moisture_avg, flow_litres
       FROM reading_daily WHERE zone_id = 14`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ day: '2026-10-01', samples: 6, moisture_min: 30, moisture_max: 35 });
    expect(Number(rows[0].moisture_avg)).toBeCloseTo(32.5, 3);
    // five 1-minute intervals at 1 L/min; the first reading has no earlier reading to measure from
    expect(Number(rows[0].flow_litres)).toBeCloseTo(5, 3);
  });

  it('running the rollup again changes nothing', async () => {
    await rollupDays(pool, 14, '2026-10-01', '2026-10-01', OFF);
    const n = await pool.query('SELECT count(*) AS n FROM reading_daily WHERE zone_id = 14');
    expect(Number(n.rows[0].n)).toBe(1);
    const again = await pool.query('SELECT samples, flow_litres FROM reading_daily WHERE zone_id = 14');
    expect(again.rows[0]).toMatchObject({ samples: 6 });
  });

  it('raw readings are removed only for days that have a summary, and only when older than the cutoff', async () => {
    // cutoff 2026-11-09: the October day is older and summarised; the December day is recent; both are kept
    // until a rollup exists for them. 2026-12-08 has no summary yet, so it must survive regardless.
    const removed = await pruneRaw(pool, '2026-11-09', OFF);
    expect(removed).toBe(6);
    const left = await pool.query('SELECT count(*) AS n FROM reading WHERE zone_id = 14');
    expect(Number(left.rows[0].n)).toBe(3);                    // the December readings are still there
    const summary = await pool.query('SELECT samples FROM reading_daily WHERE zone_id = 14');
    expect(summary.rows[0]).toMatchObject({ samples: 6 });     // the summary outlives the raw data
  });

  it('a day without a summary is never deleted, even when it is old', async () => {
    // zone 15: an old day, but no rollup was run for it
    await pool.query("INSERT INTO zone (id, device_id, name) VALUES (15, 'node-1', 'Belum diringkas') ON CONFLICT (id) DO NOTHING");
    await pool.query("INSERT INTO reading (device_id, zone_id, ts, seq, moisture_pct, temp_c, flow_lpm) VALUES ('node-1', 15, to_timestamp($1), 1, 40, 25, 0)", [localMs('2026-09-01', 8, 0) / 1000]);
    await pruneRaw(pool, '2026-11-09', OFF);
    const kept = await pool.query('SELECT count(*) AS n FROM reading WHERE zone_id = 15');
    expect(Number(kept.rows[0].n)).toBe(1);
  });

  it('maintenance: retention 0 keeps everything; with retention, only summarised days inside the window lose raw data', async () => {
    const now = Date.parse('2026-12-09T12:00:00Z');
    // retention 0 = keep everything: nothing is deleted, but the summaries are still kept up to date
    const keepAll = await runMaintenance(pool, { now, offsetMin: OFF, rawRetentionDays: 0 });
    expect(keepAll.pruned).toBe(0);
    // with 90 days: the October readings are inside the retention, so nothing is removed.
    // The 2026-12-08 readings are rolled up now (they had no summary).
    const kept90 = await runMaintenance(pool, { now, offsetMin: OFF, rawRetentionDays: 90 });
    expect(kept90.pruned).toBe(0);
    expect(kept90.rolledUp).toBeGreaterThanOrEqual(1);
    const dec = await pool.query("SELECT samples FROM reading_daily WHERE zone_id = 14 AND day = '2026-12-08'");
    expect(dec.rows[0]).toMatchObject({ samples: 3 });
    // zone 15 (2026-09-01) is older than the rollup window, so it is neither summarised nor deleted
    const z15 = await pool.query('SELECT count(*) AS n FROM reading WHERE zone_id = 15');
    expect(Number(z15.rows[0].n)).toBe(1);
  });
});
