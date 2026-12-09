import type { Pool } from 'pg';
import { findOfflineDevices } from '../domain/alerts.js';
import type { ZoneStatus } from './commands.js';

const ZONES_SQL = `
  SELECT z.id, z.name, z.device_id, z.enabled,
         r.moisture_pct, r.temp_c, r.humidity_pct, r.flow_lpm,
         extract(epoch FROM r.ts) * 1000 AS ts_ms, p.kind
  FROM zone z
  LEFT JOIN LATERAL (SELECT * FROM reading WHERE zone_id = z.id ORDER BY ts DESC LIMIT 1) r ON true
  LEFT JOIN LATERAL (SELECT kind FROM pump_event WHERE zone_id = z.id AND kind IN ('start','stop','fault')
                     ORDER BY ts DESC LIMIT 1) p ON true
  ORDER BY z.id`;

const PUMP = { start: 'running', stop: 'idle', fault: 'fault' } as const;

interface ZoneRow {
  id: number;
  name: string;
  device_id: string;
  enabled: boolean;
  moisture_pct: number | null;
  temp_c: number | null;
  humidity_pct: number | null;
  flow_lpm: number | null;
  ts_ms: string | number | null;
  kind: keyof typeof PUMP | null;
}

const num = (v: number | null) => (v === null ? undefined : Math.round(v * 10) / 10);

export function pgZones(pool: Pool): () => Promise<ZoneStatus[]> {
  return async () => {
    const { rows } = await pool.query<ZoneRow>(ZONES_SQL);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      deviceId: r.device_id,
      moisturePct: num(r.moisture_pct),
      tempC: num(r.temp_c),
      humidityPct: num(r.humidity_pct),
      flowLpm: num(r.flow_lpm),
      lastReadingAt: r.ts_ms === null ? undefined : Number(r.ts_ms),
      // Derived from the last pump event, so it is only as fresh as the events that arrived.
      pump: r.kind ? PUMP[r.kind] : undefined,
      enabled: r.enabled,
    }));
  };
}

export function pgOfflineDevices(pool: Pool, intervalMs: number, now: () => number): () => Promise<string[]> {
  return async () => {
    const { rows } = await pool.query<{ id: string; ms: string | null }>(
      "SELECT id, extract(epoch FROM last_seen_at) * 1000 AS ms FROM device WHERE state <> 'deactivated'",
    );
    return findOfflineDevices(
      rows.map((r) => ({ id: r.id, lastSeenMs: r.ms === null ? null : Number(r.ms), intervalMs })),
      now(),
    );
  };
}
