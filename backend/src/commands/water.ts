import type { Pool } from 'pg';
import type { WaterGuard } from './dispatcher.js';

// Litres used today (local day, UTC_OFFSET_MIN) from flow readings; a gap longer than 5 minutes
// counts as 5 minutes. Same day definition as the water report.
// $2 is the instant at which the local day started, computed by the caller from the injected clock.
const SQL = `
  WITH r AS (
    SELECT ts, flow_lpm, extract(epoch FROM ts - lag(ts) OVER (ORDER BY ts)) AS dt
    FROM reading
    WHERE zone_id = $1
      AND ts >= COALESCE((SELECT max(ts) FROM reading WHERE zone_id = $1 AND ts < $2::timestamptz), $2::timestamptz)
  )
  SELECT coalesce(sum(flow_lpm * least(coalesce(dt, 0), $3::int) / 60.0), 0) AS used,
         (SELECT daily_cap_l FROM zone WHERE id = $1) AS cap,
         (SELECT enabled FROM zone WHERE id = $1) AS enabled
  FROM r
  WHERE r.ts >= $2::timestamptz`;

// Start of the local day (UTC offset in minutes) that contains nowMs, as an ISO instant.
export function localDayStart(nowMs: number, offsetMin: number): string {
  const day = new Date(nowMs + offsetMin * 60_000).toISOString().slice(0, 10);
  return new Date(Date.parse(`${day}T00:00:00Z`) - offsetMin * 60_000).toISOString();
}

export function pgWaterGuard(pool: Pool, offsetMin = 0, now: () => number = () => Date.now(), gapCapS = 300): WaterGuard {
  return async (zoneId) => {
    const { rows } = await pool.query<{ used: number | string; cap: number | string | null; enabled: boolean | null }>(SQL, [zoneId, localDayStart(now(), offsetMin), gapCapS]);
    const row = rows[0];
    // An unknown zone is not in service: fail closed.
    return {
      usedL: Number(row?.used ?? 0),
      capL: row?.cap == null ? null : Number(row.cap),
      enabled: row?.enabled ?? false,
    };
  };
}
