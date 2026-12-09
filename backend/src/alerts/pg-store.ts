import type { Pool } from 'pg';
import type { Alert, AlertType, Severity } from '../domain/alerts.js';
import type { AlertStore } from './service.js';

const ms = (v: number | undefined) => (v === undefined ? null : v / 1000); // to_timestamp takes seconds

interface Row {
  id: string;
  type: AlertType;
  device_id: string;
  zone_id: number | null;
  severity: Severity;
  status: Alert['status'];
  message: string;
  raised_ms: string;
  acknowledged_by: string | null;
  acknowledged_ms: string | null;
  last_notified_ms: string | null;
  notified_count: number;
  held: boolean;
}

const opt = (v: string | null) => (v === null ? undefined : Number(v));

export class PgAlertStore implements AlertStore {
  constructor(private readonly pool: Pool) {}

  async save(a: Alert): Promise<void> {
    await this.pool.query(
      `INSERT INTO alert (id, type, device_id, zone_id, severity, status, message, raised_at, resolved_at,
                          acknowledged_by, acknowledged_at, last_notified_at, notified_count, held)
       VALUES ($1,$2,$3,$4,$5,$6,$7,to_timestamp($8),to_timestamp($9),$10,to_timestamp($11),to_timestamp($12),$13,$14)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, message = EXCLUDED.message,
         resolved_at = EXCLUDED.resolved_at, acknowledged_by = EXCLUDED.acknowledged_by,
         acknowledged_at = EXCLUDED.acknowledged_at, last_notified_at = EXCLUDED.last_notified_at,
         notified_count = EXCLUDED.notified_count, held = EXCLUDED.held`,
      [
        a.id, a.key.type, a.key.deviceId, a.key.zoneId, a.severity, a.status, a.message,
        a.raisedAt / 1000, ms(a.resolvedAt), a.acknowledgedBy ?? null, ms(a.acknowledgedAt),
        ms(a.lastNotifiedAt), a.notifiedCount, a.held,
      ],
    );
  }

  async loadActive(): Promise<{ active: Alert[]; nextId: number }> {
    const { rows } = await this.pool.query<Row>(
      `SELECT id, type, device_id, zone_id, severity, status, message,
              extract(epoch FROM raised_at) * 1000 AS raised_ms, acknowledged_by,
              extract(epoch FROM acknowledged_at) * 1000 AS acknowledged_ms,
              extract(epoch FROM last_notified_at) * 1000 AS last_notified_ms, notified_count, held
       FROM alert WHERE status <> 'resolved' ORDER BY id`,
    );
    const max = await this.pool.query<{ max: string | null }>('SELECT max(id) AS max FROM alert');
    return {
      nextId: Number(max.rows[0]?.max ?? 0) + 1,
      active: rows.map((r) => ({
        id: Number(r.id),
        key: { type: r.type, deviceId: r.device_id, zoneId: r.zone_id },
        severity: r.severity,
        status: r.status,
        message: r.message,
        raisedAt: Number(r.raised_ms),
        acknowledgedBy: r.acknowledged_by ?? undefined,
        acknowledgedAt: opt(r.acknowledged_ms),
        lastNotifiedAt: opt(r.last_notified_ms),
        notifiedCount: r.notified_count,
        held: r.held,
      })),
    };
  }
}
