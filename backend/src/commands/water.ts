import type { Pool } from 'pg';
import type { WaterGuard } from './dispatcher.js';

// Litres used today (local day, UTC_OFFSET_MIN) from flow readings; a gap longer than 5 minutes
// counts as 5 minutes. Same day definition as the water report.
const SQL = `
  WITH bounds AS (
    -- local midnight as an instant, computed from UTC wall time so the database session zone does not matter
    SELECT ((date_trunc('day', (now() AT TIME ZONE 'UTC') + make_interval(mins => $2)) - make_interval(mins => $2))
            AT TIME ZONE 'UTC') AS start
  ),
  r AS (
    SELECT ts, flow_lpm, extract(epoch FROM ts - lag(ts) OVER (ORDER BY ts)) AS dt
    FROM reading, bounds
    WHERE zone_id = $1
      AND ts >= COALESCE((SELECT max(ts) FROM reading WHERE zone_id = $1 AND ts < bounds.start), bounds.start)
  )
  SELECT coalesce(sum(flow_lpm * least(coalesce(dt, 0), 300) / 60.0), 0) AS used,
         (SELECT daily_cap_l FROM zone WHERE id = $1) AS cap,
         (SELECT enabled FROM zone WHERE id = $1) AS enabled
  FROM r, bounds
  WHERE r.ts >= bounds.start`;

export function pgWaterGuard(pool: Pool, offsetMin = 0): WaterGuard {
  return async (zoneId) => {
    const { rows } = await pool.query<{ used: number | string; cap: number | string | null; enabled: boolean | null }>(SQL, [zoneId, offsetMin]);
    const row = rows[0];
    // An unknown zone is not in service: fail closed.
    return {
      usedL: Number(row?.used ?? 0),
      capL: row?.cap == null ? null : Number(row.cap),
      enabled: row?.enabled ?? false,
    };
  };
}
