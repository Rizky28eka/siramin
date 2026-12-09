import type { Pool } from 'pg';

// Daily summary and raw-data retention. The rule: raw readings are deleted only for a local
// day that has a summary, and only when that day is older than the retention. A summary is
// kept indefinitely (it is the season history).

const DAY_MS = 86_400_000;

function localDayOf(nowMs: number, offsetMin: number): string {
  return new Date(nowMs + offsetMin * 60_000).toISOString().slice(0, 10);
}

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

// Summarises local days [from, to] (inclusive) for one zone, or every zone when zoneId is null.
// Idempotent: a day is overwritten with the same result when rolled up again.
// Litres use the same rule as the report: a gap longer than 5 minutes counts as 5 minutes, and
// the previous reading before the first day is used, so the first reading of a day is not special.
const ROLLUP = `
  WITH rng AS (
    SELECT ($3::timestamptz) AS s, ($4::timestamptz) AS e
  ),
  inwin AS (
    SELECT device_id, zone_id, ts, flow_lpm, moisture_pct, temp_c, true AS inr
    FROM reading, rng
    WHERE ts >= rng.s AND ts < rng.e AND ($1::int IS NULL OR zone_id = $1)
    UNION ALL
    SELECT device_id, zone_id, max(ts), NULL, NULL, NULL, false
    FROM reading, rng
    WHERE ts < rng.s AND ($1::int IS NULL OR zone_id = $1)
    GROUP BY device_id, zone_id
  ),
  lagged AS (
    SELECT device_id, zone_id, ts, flow_lpm, moisture_pct, temp_c, inr,
           extract(epoch FROM ts - lag(ts) OVER (PARTITION BY device_id, zone_id ORDER BY ts)) AS dt
    FROM inwin
  )
  INSERT INTO reading_daily (device_id, zone_id, day, samples, moisture_avg, moisture_min, moisture_max, temp_avg, flow_litres)
  SELECT device_id, zone_id,
         ((ts AT TIME ZONE 'UTC') + make_interval(mins => $2))::date AS day,
         count(*) FILTER (WHERE moisture_pct IS NOT NULL),
         avg(moisture_pct), min(moisture_pct), max(moisture_pct), avg(temp_c),
         sum(coalesce(flow_lpm, 0) * least(coalesce(dt, 0), $5::int) / 60.0)
  FROM lagged
  WHERE inr
  GROUP BY device_id, zone_id, day
  ON CONFLICT (device_id, zone_id, day) DO UPDATE SET
    samples = EXCLUDED.samples, moisture_avg = EXCLUDED.moisture_avg, moisture_min = EXCLUDED.moisture_min,
    moisture_max = EXCLUDED.moisture_max, temp_avg = EXCLUDED.temp_avg, flow_litres = EXCLUDED.flow_litres`;

export async function rollupDays(pool: Pool, zoneId: number | null, from: string, to: string, offsetMin: number, gapCapS = 300): Promise<number> {
  const s = new Date(Date.parse(`${from}T00:00:00Z`) - offsetMin * 60_000).toISOString();
  const e = new Date(Date.parse(`${addDays(to, 1)}T00:00:00Z`) - offsetMin * 60_000).toISOString();
  const res = await pool.query(ROLLUP, [zoneId, offsetMin, s, e, gapCapS]);
  return res.rowCount ?? 0;
}

// Deletes raw readings that are on a local day before cutoffDay AND that day has a summary.
export async function pruneRaw(pool: Pool, cutoffDay: string, offsetMin: number): Promise<number> {
  const res = await pool.query(
    `DELETE FROM reading r
     USING reading_daily d
     WHERE d.device_id = r.device_id AND d.zone_id = r.zone_id
       AND d.day = ((r.ts AT TIME ZONE 'UTC') + make_interval(mins => $2))::date
       AND d.day < $1::date`,
    [cutoffDay, offsetMin],
  );
  return res.rowCount ?? 0;
}

export interface MaintenanceResult {
  rolledUp: number;
  pruned: number;
}

// Run about once an hour. Summarises the recent window (retention + 2 days, so late readings are
// included), then removes raw data older than the retention where a summary exists.
export async function runMaintenance(
  pool: Pool,
  p: { now: number; offsetMin: number; rawRetentionDays: number; gapCapS?: number },
): Promise<MaintenanceResult> {
  const today = localDayOf(p.now, p.offsetMin);
  const yesterday = addDays(today, -1);
  const lookback = p.rawRetentionDays > 0 ? p.rawRetentionDays + 2 : 30;
  const rolledUp = await rollupDays(pool, null, addDays(yesterday, -lookback), yesterday, p.offsetMin, p.gapCapS ?? 300);
  let pruned = 0;
  if (p.rawRetentionDays > 0) {
    pruned = await pruneRaw(pool, addDays(today, -p.rawRetentionDays), p.offsetMin);
  }
  return { rolledUp, pruned };
}
