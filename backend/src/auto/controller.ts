import type { Pool } from 'pg';
import { decideZone, dueSchedules, type ScheduleDef, type ZoneMode } from '../domain/auto-irrigation.js';
import type { CommandRecord, CommandTracker } from '../domain/command-tracker.js';
import type { CreateInput } from '../domain/command-tracker.js';
import type { RequestResult } from '../commands/dispatcher.js';

export interface AutoDeps {
  pool: Pool;
  tracker: CommandTracker;
  request: (input: CreateInput, actor: string) => Promise<RequestResult>;
  now: () => number;
  offsetMin: number;
  freshMaxAgeMs: number;
  onError: (err: unknown) => void;
}

export interface ZoneStatusLine {
  zoneId: number;
  action: 'start' | 'stop' | 'none' | 'error';
  reason: string;
  at: number;
}

// Reads the real state of each zone from the database, asks the pure decision function, and sends
// commands through the dispatcher. It never talks to the pump directly.
export class AutoIrrigation {
  private readonly last = new Map<number, ZoneStatusLine>();
  private readonly scheduleDay = new Map<number, string>();

  constructor(private readonly d: AutoDeps) {}

  lastDecisions(): ZoneStatusLine[] {
    return [...this.last.values()].sort((a, b) => a.zoneId - b.zoneId);
  }

  // Restores "already ran today" for schedules from the audit log, so a restart does not repeat a run.
  async init(): Promise<void> {
    const { rows } = await this.d.pool.query<{ actor: string; ts_ms: string }>(
      `SELECT actor, extract(epoch FROM ts) * 1000 AS ts_ms FROM audit_log
       WHERE action IN ('pump.command.request', 'schedule.skipped') AND actor LIKE 'schedule:%' AND ts > now() - interval '2 days'`,
    );
    for (const r of rows) {
      const id = Number(r.actor.split(':')[1]);
      const day = new Date(Number(r.ts_ms) + this.d.offsetMin * 60_000).toISOString().slice(0, 10);
      this.scheduleDay.set(id, day);
    }
  }

  async tick(): Promise<void> {
    const zones = await this.d.pool.query<{
      id: number; device_id: string; mode: ZoneMode; enabled: boolean; on_below: number; off_above: number;
      max_run_s: number; min_rest_s: number;
    }>('SELECT id, device_id, mode, enabled, on_below, off_above, max_run_s, min_rest_s FROM zone ORDER BY id');
    for (const z of zones.rows) {
      try {
        if (z.mode !== 'auto') {
          this.last.set(z.id, { zoneId: z.id, action: 'none', reason: 'mode bukan otomatis', at: this.d.now() });
          continue;
        }
        const s = await this.zoneState(z.id);
        const decision = decideZone({
          mode: z.mode,
          enabled: z.enabled,
          moisturePct: s.moisturePct,
          readingAgeMs: s.readingAgeMs,
          freshMaxAgeMs: this.d.freshMaxAgeMs,
          sensorStuck: s.sensorStuck,
          fault: s.fault,
          pumpRunning: s.pumpRunning,
          lastStopMs: s.lastStopMs,
          pendingCommand: this.pending(z.id),
          rule: { onBelow: z.on_below, offAbove: z.off_above, maxRunS: z.max_run_s, minRestS: z.min_rest_s },
          now: this.d.now(),
        });
        const at = this.d.now();
        if (decision.action === 'none') {
          this.last.set(z.id, { zoneId: z.id, action: 'none', reason: decision.reason, at });
          continue;
        }
        const input: CreateInput =
          decision.action === 'start'
            ? { deviceId: z.device_id, zoneId: z.id, action: 'on', durationS: decision.durationS }
            : { deviceId: z.device_id, zoneId: z.id, action: 'off' };
        const res = await this.d.request(input, `auto:zone-${z.id}`);
        this.last.set(z.id, {
          zoneId: z.id,
          action: res.ok ? decision.action : 'error',
          reason: res.ok ? decision.reason : res.error,
          at,
        });
      } catch (err) {
        this.d.onError(err);
      }
    }
  }

  // Due schedules for this minute: run them, or skip a "only when dry" schedule that is not needed.
  async tickSchedules(): Promise<Array<{ scheduleId: number; ran: boolean; reason: string }>> {
    const { rows } = await this.d.pool.query<{ id: number; zone_id: number; at_local: string; duration_s: number; only_if_dry: boolean; enabled: boolean; device_id: string }>(
      `SELECT s.id, s.zone_id, to_char(s.at_local, 'HH24:MI') AS at_local, s.duration_s, s.only_if_dry, s.enabled, z.device_id
       FROM schedule s JOIN zone z ON z.id = s.zone_id`,
    );
    const defs: ScheduleDef[] = rows.map((r) => ({ id: r.id, zoneId: r.zone_id, atLocal: r.at_local, durationS: r.duration_s, onlyIfDry: r.only_if_dry, enabled: r.enabled }));
    const lastRunDay: Record<number, string> = Object.fromEntries(this.scheduleDay);
    const out: Array<{ scheduleId: number; ran: boolean; reason: string }> = [];
    for (const due of dueSchedules(defs, this.d.now(), this.d.offsetMin, lastRunDay)) {
      const row = rows.find((r) => r.id === due.scheduleId)!;
      this.scheduleDay.set(due.scheduleId, due.day); // decided for today, run or skipped
      if (due.onlyIfDry) {
        const s = await this.zoneState(due.zoneId);
        const z = await this.d.pool.query<{ on_below: number }>('SELECT on_below FROM zone WHERE id = $1', [due.zoneId]);
        const needed = s.moisturePct !== undefined && s.readingAgeMs !== undefined && s.readingAgeMs <= this.d.freshMaxAgeMs && s.moisturePct <= Number(z.rows[0]?.on_below ?? 30);
        if (!needed) {
          const reason = 'tanah belum perlu disiram (atau data tidak segar)';
          // recorded, so a restart does not decide the same skip again
          await this.d.pool.query(
            "INSERT INTO audit_log (actor, action, detail) VALUES ($1, 'schedule.skipped', $2::jsonb)",
            [`schedule:${due.scheduleId}`, JSON.stringify({ zoneId: due.zoneId, reason })],
          );
          out.push({ scheduleId: due.scheduleId, ran: false, reason });
          continue;
        }
      }
      const res = await this.d.request({ deviceId: row.device_id, zoneId: due.zoneId, action: 'on', durationS: due.durationS }, `schedule:${due.scheduleId}`);
      out.push({ scheduleId: due.scheduleId, ran: res.ok, reason: res.ok ? 'dijalankan' : res.error });
    }
    return out;
  }

  private pending(zoneId: number): boolean {
    const for_ = (c: CommandRecord) => c.zoneId === zoneId;
    return [...this.d.tracker.list('requested'), ...this.d.tracker.list('delivered')].some(for_);
  }

  private async zoneState(zoneId: number): Promise<{
    moisturePct: number | undefined; readingAgeMs: number | undefined; sensorStuck: boolean;
    fault: boolean; pumpRunning: boolean; lastStopMs: number | undefined;
  }> {
    // Age is computed against the injected clock, not the database clock, so simulations and tests
    // with a fast clock see the same freshness the server would see in production.
    const r = await this.d.pool.query<{ moisture_pct: number | null; ts_ms: string | null }>(
      `SELECT moisture_pct, extract(epoch FROM ts) * 1000 AS ts_ms
       FROM reading WHERE zone_id = $1 AND moisture_pct IS NOT NULL ORDER BY ts DESC LIMIT 1`, [zoneId]);
    const stuck = await this.d.pool.query(
      "SELECT 1 FROM alert WHERE zone_id = $1 AND type = 'stuck-sensor' AND status <> 'resolved' LIMIT 1", [zoneId]);
    const ev = await this.d.pool.query<{ kind: string; reason: string; ts_ms: string }>(
      `SELECT kind, reason, extract(epoch FROM ts) * 1000 AS ts_ms FROM pump_event WHERE zone_id = $1 ORDER BY ts DESC, id DESC LIMIT 20`, [zoneId]);
    // latest pump state: the newest start/stop/fault event decides whether it is running
    const lastPump = ev.rows.find((e) => e.kind === 'start' || e.kind === 'stop' || e.kind === 'fault');
    const lastStop = ev.rows.find((e) => e.kind === 'stop');
    // a fault stands until the node reports fault-cleared, which comes after the fault in time
    const faultIdx = ev.rows.findIndex((e) => e.kind === 'fault');
    const clearedAfter = faultIdx > 0 && ev.rows.slice(0, faultIdx).some((e) => e.reason === 'fault-cleared');
    const fault = faultIdx >= 0 && !clearedAfter;
    const m = r.rows[0];
    return {
      moisturePct: m?.moisture_pct == null ? undefined : Number(m.moisture_pct),
      readingAgeMs: m?.ts_ms == null ? undefined : Math.max(0, this.d.now() - Number(m.ts_ms)),
      sensorStuck: stuck.rows.length > 0,
      fault,
      pumpRunning: lastPump?.kind === 'start',
      lastStopMs: lastStop ? Number(lastStop.ts_ms) : undefined,
    };
  }
}
