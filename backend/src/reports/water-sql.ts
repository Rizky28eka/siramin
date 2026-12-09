import type { Pool } from 'pg';
import type { DayLitres } from '../domain/water.js';

// Litres per local day from flow readings: each reading's flow times the seconds since the
// previous reading, where a gap longer than gapCapS (DEMO default 300 s) counts as gapCapS. Days follow the
// installation's UTC offset (UTC_OFFSET_MIN), the same definition as the daily cap and alerts.
// The window starts at the last reading before the first day, so the first reading of the
// first day has its real previous reading and is not treated as the start of the series.
const SQL = `
  WITH r AS (
    SELECT ts, flow_lpm, extract(epoch FROM ts - lag(ts) OVER (ORDER BY ts)) AS dt
    FROM reading
    WHERE zone_id = $1
      AND ts >= COALESCE((SELECT max(ts) FROM reading WHERE zone_id = $1 AND ts < $2::timestamptz), $2::timestamptz)
      AND ts < $3::timestamptz
  )
  -- the local calendar day, from UTC wall time (not the session time zone)
  SELECT to_char(((ts AT TIME ZONE 'UTC') + make_interval(mins => $4))::date, 'YYYY-MM-DD') AS day,
         sum(flow_lpm * least(coalesce(dt, 0), $5::int) / 60.0) AS litres
  FROM r
  WHERE ts >= $2::timestamptz
  GROUP BY 1
  ORDER BY 1`;

// Local day boundaries as instants: midnight of `from` up to (not including) midnight after `to`.
export function localRange(from: string, to: string, offsetMin: number): { start: string; end: string } {
  const start = Date.parse(`${from}T00:00:00Z`) - offsetMin * 60_000;
  const end = Date.parse(`${to}T00:00:00Z`) + 86_400_000 - offsetMin * 60_000;
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

export async function dailyLitres(pool: Pool, zoneId: number, from: string, to: string, offsetMin: number, gapCapS = 300): Promise<DayLitres[]> {
  const { start, end } = localRange(from, to, offsetMin);
  const { rows } = await pool.query<{ day: string; litres: string | number }>(SQL, [zoneId, start, end, offsetMin, gapCapS]);
  return rows.map((r) => ({ day: r.day, litres: Number(r.litres) }));
}
