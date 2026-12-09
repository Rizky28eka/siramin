import { decide } from './irrigation.js';

// Server-side automatic irrigation and schedules. Pure: state is passed in, decisions come out.
// The node obeys whatever this returns, and stops on its own when the command expires (see the
// firmware supervisor). Nothing here is a safety guarantee on its own; it is the decision layer.

export type ZoneMode = 'off' | 'manual' | 'auto';

export interface ZoneInput {
  mode: ZoneMode;
  enabled: boolean; // false = switched off for maintenance (task 4.1)
  moisturePct: number | undefined;
  readingAgeMs: number | undefined; // age of the newest moisture reading
  freshMaxAgeMs: number; // older than this = stale, no decision
  sensorStuck: boolean;
  fault: boolean; // latched fault on the node
  pumpRunning: boolean;
  lastStopMs: number | undefined;
  pendingCommand: boolean; // a command for this zone is still on its way
  rule: { onBelow: number; offAbove: number; maxRunS: number; minRestS: number };
  now: number;
}

export type ZoneDecision =
  | { action: 'start'; durationS: number; reason: string }
  | { action: 'stop'; reason: string }
  | { action: 'none'; reason: string };

export function decideZone(z: ZoneInput): ZoneDecision {
  const block = (reason: string): ZoneDecision => ({ action: 'none', reason });
  if (z.mode !== 'auto') return block('mode bukan otomatis');
  if (!z.enabled) return block('zona dalam perawatan');
  if (z.pendingCommand) return block('perintah sebelumnya belum selesai');
  if (z.fault) return block('fault pada node, perlu dibersihkan operator');
  if (z.moisturePct === undefined || z.readingAgeMs === undefined) return block('belum ada pembacaan');
  if (z.readingAgeMs > z.freshMaxAgeMs) return block('pembacaan terlalu lama, tidak mengambil keputusan');
  if (z.sensorStuck) return block('sensor kelembapan diam');

  const decision = decide({ onBelow: z.rule.onBelow, offAbove: z.rule.offAbove, maxRunSeconds: z.rule.maxRunS }, z.moisturePct, z.pumpRunning);
  if (decision === 'stop') return { action: 'stop', reason: 'basah' };
  if (decision === 'hold') return block('di dalam pita histeresis');
  // decision === 'start'
  if (z.lastStopMs !== undefined && z.now - z.lastStopMs < z.rule.minRestS * 1000) return block('istirahat');
  return { action: 'start', durationS: z.rule.maxRunS, reason: 'kering' };
}

export interface ScheduleDef {
  id: number;
  zoneId: number;
  atLocal: string; // 'HH:MM' local time
  durationS: number;
  onlyIfDry: boolean;
  enabled: boolean;
}

export interface DueSchedule {
  scheduleId: number;
  zoneId: number;
  durationS: number;
  onlyIfDry: boolean;
  day: string; // local 'YYYY-MM-DD' the schedule is due for
}

// A schedule is due once per local day, at or after its time. `lastRunDay` maps schedule id to the
// local day it last ran; a day already in there is not due again.
export function dueSchedules(
  schedules: readonly ScheduleDef[],
  nowMs: number,
  offsetMin: number,
  lastRunDay: Readonly<Record<number, string>>,
): DueSchedule[] {
  const local = new Date(nowMs + offsetMin * 60_000);
  const day = local.toISOString().slice(0, 10);
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  const out: DueSchedule[] = [];
  for (const s of schedules) {
    if (!s.enabled) continue;
    const m = /^(\d{2}):(\d{2})$/.exec(s.atLocal);
    if (!m) continue;
    const at = Number(m[1]) * 60 + Number(m[2]);
    if (minutes < at || lastRunDay[s.id] === day) continue;
    out.push({ scheduleId: s.id, zoneId: s.zoneId, durationS: s.durationS, onlyIfDry: s.onlyIfDry, day });
  }
  return out;
}
