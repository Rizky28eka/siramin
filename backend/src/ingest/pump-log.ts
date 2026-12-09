import type { Pool } from 'pg';
import type { AuditSink } from '../commands/dispatcher.js';
import type { PumpLog } from './router.js';

export class PgPumpLog implements PumpLog, AuditSink {
  constructor(private readonly pool: Pool) {}

  async addPumpEvent(zoneId: number, ts: number, kind: string, reason: string): Promise<void> {
    await this.pool.query('INSERT INTO pump_event (zone_id, ts, kind, reason) VALUES ($1, to_timestamp($2), $3, $4)', [
      zoneId,
      ts,
      kind,
      reason,
    ]);
  }

  async add(actor: string, action: string, detail: unknown): Promise<void> {
    await this.pool.query('INSERT INTO audit_log (actor, action, detail) VALUES ($1, $2, $3::jsonb)', [
      actor,
      action,
      JSON.stringify(detail ?? null),
    ]);
  }
}
