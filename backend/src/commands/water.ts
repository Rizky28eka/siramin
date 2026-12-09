import type { Pool } from 'pg';
import type { WaterGuard } from './dispatcher.js';

// Litres used today (database time zone) estimated from flow readings; a gap longer than
// 5 minutes counts as 5 minutes. Same estimate as the Grafana "Water used per day" panel.
const SQL = `
  WITH r AS (
    SELECT flow_lpm, extract(epoch FROM ts - lag(ts) OVER (ORDER BY ts)) AS dt
    FROM reading WHERE zone_id = $1 AND ts >= date_trunc('day', now())
  )
  SELECT coalesce(sum(flow_lpm * least(coalesce(dt, 0), 300) / 60.0), 0) AS used,
         (SELECT daily_cap_l FROM zone WHERE id = $1) AS cap,
         (SELECT enabled FROM zone WHERE id = $1) AS enabled
  FROM r`;

export function pgWaterGuard(pool: Pool): WaterGuard {
  return async (zoneId) => {
    const { rows } = await pool.query<{ used: number | string; cap: number | string | null; enabled: boolean | null }>(SQL, [zoneId]);
    const row = rows[0];
    // An unknown zone is not in service: fail closed.
    return {
      usedL: Number(row?.used ?? 0),
      capL: row?.cap == null ? null : Number(row.cap),
      enabled: row?.enabled ?? false,
    };
  };
}
