import type { Pool } from 'pg';
import { findOfflineDevices } from '../domain/alerts.js';
import { actionsFromOfflineSweep } from './rules.js';
import type { AlertService } from './service.js';

// Marks silent devices offline and raises or clears their alerts. Call every ~30 s.
export async function sweepOffline(pool: Pool, svc: AlertService, intervalMs: number, now: () => number): Promise<string[]> {
  const { rows } = await pool.query<{ id: string; ms: string | null }>(
    "SELECT id, extract(epoch FROM last_seen_at) * 1000 AS ms FROM device WHERE state <> 'deactivated'",
  );
  const offline = findOfflineDevices(
    rows.map((r) => ({ id: r.id, lastSeenMs: r.ms === null ? null : Number(r.ms), intervalMs })),
    now(),
  );
  if (offline.length) await pool.query("UPDATE device SET state = 'offline' WHERE id = ANY($1) AND state = 'active'", [offline]);
  await svc.apply(actionsFromOfflineSweep(offline, rows.map((r) => r.id)));
  return offline;
}
