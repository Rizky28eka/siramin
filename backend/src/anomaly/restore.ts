import type { Pool } from 'pg';
import type { AnomalyDetector } from '../domain/anomaly.js';

// After a restart, the detector needs to know whether each zone's pump was running.
export async function restorePumpStates(pool: Pool, det: AnomalyDetector): Promise<number> {
  const { rows } = await pool.query<{ device_id: string; zone_id: number; kind: string }>(
    `SELECT DISTINCT ON (p.zone_id) z.device_id, p.zone_id, p.kind
     FROM pump_event p JOIN zone z ON z.id = p.zone_id
     WHERE p.kind IN ('start','stop','fault')
     ORDER BY p.zone_id, p.ts DESC`,
  );
  for (const r of rows) {
    det.restorePump({ deviceId: r.device_id, zoneId: r.zone_id }, r.kind === 'start' ? 'running' : 'idle');
  }
  return rows.length;
}
