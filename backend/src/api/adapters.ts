import type { Pool } from 'pg';
import type { CommandDispatcher } from '../commands/dispatcher.js';
import type { AlertService } from '../alerts/service.js';
import type { ApiDeps, ZoneView } from './app.js';

export function auditPort(pool: Pool): ApiDeps['audit'] {
  return {
    async add(actor, action, detail) {
      await pool.query('INSERT INTO audit_log (actor, action, detail) VALUES ($1, $2, $3::jsonb)', [actor, action, JSON.stringify(detail ?? null)]);
    },
    async list(limit) {
      const { rows } = await pool.query(
        'SELECT id, ts, actor, action, detail FROM audit_log ORDER BY id DESC LIMIT $1', [limit]);
      return rows.map((r) => ({ id: Number(r.id), ts: new Date(r.ts).toISOString(), actor: r.actor, action: r.action, detail: r.detail }));
    },
  };
}

const ZONE_SQL = `SELECT id, name, device_id, mode, enabled, on_below, off_above, max_run_s, min_rest_s FROM zone`;
const toView = (r: Record<string, unknown>): ZoneView => ({
  id: Number(r.id), name: String(r.name), deviceId: String(r.device_id), mode: r.mode as ZoneView['mode'],
  enabled: Boolean(r.enabled), onBelow: Number(r.on_below), offAbove: Number(r.off_above),
  maxRunS: Number(r.max_run_s), minRestS: Number(r.min_rest_s),
});

const COLUMN: Record<string, string> = { mode: 'mode', enabled: 'enabled', onBelow: 'on_below', offAbove: 'off_above', maxRunS: 'max_run_s', minRestS: 'min_rest_s' };

export function zonesPort(pool: Pool): ApiDeps['zones'] {
  return {
    async list() {
      return (await pool.query(`${ZONE_SQL} ORDER BY id`)).rows.map(toView);
    },
    async get(id) {
      const r = await pool.query(`${ZONE_SQL} WHERE id = $1`, [id]);
      return r.rows[0] ? toView(r.rows[0]) : null;
    },
    async patch(id, patch) {
      const keys = Object.keys(patch).filter((k) => COLUMN[k]);
      if (keys.length === 0) return false;
      const sets = keys.map((k, i) => `${COLUMN[k]} = $${i + 2}`).join(', ');
      const res = await pool.query(`UPDATE zone SET ${sets} WHERE id = $1`, [id, ...keys.map((k) => (patch as Record<string, unknown>)[k])]);
      return (res.rowCount ?? 0) > 0;
    },
  };
}

export function alertsPort(svc: AlertService): ApiDeps['alerts'] {
  return {
    active() {
      return svc.active().map((a) => ({
        id: a.id, type: a.key.type, deviceId: a.key.deviceId, zoneId: a.key.zoneId, severity: a.severity, status: a.status, message: a.message,
      }));
    },
    ack(id, by) {
      return svc.acknowledge(id, by) !== null;
    },
  };
}

export function commandPort(pool: Pool, dispatcher: CommandDispatcher): ApiDeps['command'] {
  return async (zoneId, input, actor) => {
    const z = await pool.query<{ device_id: string }>('SELECT device_id FROM zone WHERE id = $1', [zoneId]);
    if (!z.rows[0]) return { ok: false, error: 'no such zone', status: 404 };
    const res = await dispatcher.request({ deviceId: z.rows[0].device_id, zoneId, action: input.action, durationS: input.durationS }, actor);
    if (!res.ok) return { ok: false, error: res.error, status: 409 };
    return { ok: true, id: res.command.id };
  };
}
