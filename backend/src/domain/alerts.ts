// Alert state machine. Pure: time is passed in, and the methods return the notifications
// the caller should send (Telegram or anything else). Nothing here touches the pump.
export type AlertType =
  | 'critical-moisture'
  | 'pump-too-long'
  | 'no-flow'
  | 'tank-empty'
  | 'device-offline'
  | 'ota-failed'
  | 'low-battery'
  | 'sensor-invalid'
  | 'command-unacknowledged'
  | 'stuck-sensor'
  | 'moisture-jump'
  | 'leak-suspected'
  | 'no-moisture-response';

export type Severity = 'critical' | 'warning';

// Critical = a pump fault or a pump whose state we cannot confirm. Quiet hours never hold these.
export const SEVERITY: Record<AlertType, Severity> = {
  'tank-empty': 'critical',
  'no-flow': 'critical',
  'pump-too-long': 'critical',
  'command-unacknowledged': 'critical',
  'critical-moisture': 'warning',
  'device-offline': 'warning',
  'ota-failed': 'warning',
  'low-battery': 'warning',
  'sensor-invalid': 'warning',
  // anomalies are warnings: they need a look, not an immediate pump action
  'stuck-sensor': 'warning',
  'moisture-jump': 'warning',
  'leak-suspected': 'warning',
  'no-moisture-response': 'warning',
};

export interface AlertKey {
  type: AlertType;
  deviceId: string;
  zoneId: number | null;
}

export type AlertStatus = 'raised' | 'acknowledged' | 'resolved';

export interface Alert {
  id: number;
  key: AlertKey;
  severity: Severity;
  status: AlertStatus;
  message: string;
  raisedAt: number;
  resolvedAt?: number | undefined;
  acknowledgedBy?: string | undefined;
  acknowledgedAt?: number | undefined;
  lastNotifiedAt?: number | undefined;
  notifiedCount: number;
  held: boolean; // a warning raised during quiet hours, waiting to be delivered
}

export interface Notification {
  kind: 'raised' | 'repeat' | 'resolved' | 'summary';
  alert?: Alert;
  text: string;
}

export interface AlertConfig {
  repeatIntervalMs: number;
  utcOffsetMin: number; // local time zone, for quiet hours and the summary
  quietHours?: { startHour: number; endHour: number } | undefined;
  summaryHour: number | null;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const keyOf = (k: AlertKey) => `${k.type}|${k.deviceId}|${k.zoneId ?? '-'}`;
const where = (k: AlertKey) => `${k.deviceId}${k.zoneId === null ? '' : ` zona ${k.zoneId}`}`;

export class AlertEngine {
  private readonly alerts = new Map<number, Alert>();
  private readonly activeByKey = new Map<string, number>();
  private nextId = 1;
  private lastSummaryDay: number | undefined;
  private started = false;

  // onChange is called after every change to an alert, so the caller can store it.
  constructor(
    private readonly cfg: AlertConfig,
    private readonly onChange?: (a: Alert) => void,
  ) {}

  // After a restart: put back the alerts that were still active and keep ids growing.
  restore(active: readonly Alert[], nextId: number): void {
    for (const a of active) {
      if (a.status === 'resolved') continue;
      this.alerts.set(a.id, { ...a });
      this.activeByKey.set(keyOf(a.key), a.id);
    }
    this.nextId = Math.max(nextId, this.nextId, ...active.map((a) => a.id + 1));
  }

  private local(now: number) {
    const t = now + this.cfg.utcOffsetMin * 60_000;
    return { day: Math.floor(t / DAY), hour: Math.floor((t % DAY) / HOUR) };
  }

  private inQuiet(now: number): boolean {
    const q = this.cfg.quietHours;
    if (!q || q.startHour === q.endHour) return false;
    const h = this.local(now).hour;
    return q.startHour < q.endHour ? h >= q.startHour && h < q.endHour : h >= q.startHour || h < q.endHour;
  }

  // A critical alert is never held; a warning is held during quiet hours.
  private mayNotify(a: Alert, now: number): boolean {
    return a.severity === 'critical' || !this.inQuiet(now);
  }

  private label(a: Alert): string {
    return a.severity === 'critical' ? 'KRITIS' : 'PERINGATAN';
  }

  raise(key: AlertKey, message: string, now: number): Notification[] {
    const existingId = this.activeByKey.get(keyOf(key));
    if (existingId !== undefined) {
      this.alerts.get(existingId)!.message = message; // same condition: no new message
      return [];
    }
    const a: Alert = {
      id: this.nextId++,
      key,
      severity: SEVERITY[key.type],
      status: 'raised',
      message,
      raisedAt: now,
      notifiedCount: 0,
      held: false,
    };
    this.alerts.set(a.id, a);
    this.activeByKey.set(keyOf(key), a.id);
    if (!this.mayNotify(a, now)) {
      a.held = true;
      this.onChange?.(a);
      return [];
    }
    this.onChange?.(a);
    return [this.notify(a, 'raised', now, `[${this.label(a)}] ${where(key)}: ${message}`)];
  }

  acknowledge(id: number, by: string, now: number): Alert | null {
    const a = this.alerts.get(id);
    if (!a || a.status !== 'raised') return null;
    a.status = 'acknowledged';
    a.acknowledgedBy = by;
    a.acknowledgedAt = now;
    this.onChange?.(a);
    return a;
  }

  resolve(key: AlertKey, now: number): Notification[] {
    const id = this.activeByKey.get(keyOf(key));
    if (id === undefined) return [];
    const a = this.alerts.get(id)!;
    this.activeByKey.delete(keyOf(key));
    a.status = 'resolved';
    a.resolvedAt = now;
    const wasHeld = a.held;
    a.held = false;
    this.onChange?.(a);
    // Nobody was told about it (held, or never delivered): nothing to take back.
    if (wasHeld || a.notifiedCount === 0) return [];
    if (!this.mayNotify(a, now)) return [];
    return [{ kind: 'resolved', alert: a, text: `[SELESAI] ${where(key)}: ${a.message}` }];
  }

  active(): Alert[] {
    return [...this.activeByKey.values()].map((id) => this.alerts.get(id)!);
  }

  tick(now: number): Notification[] {
    const out: Notification[] = [];
    for (const a of this.active()) {
      if (a.status !== 'raised' || !this.mayNotify(a, now)) continue;
      if (a.held) {
        a.held = false; // notify() below reports the change
        out.push(this.notify(a, 'raised', now, `[${this.label(a)}] ${where(a.key)}: ${a.message} (ditahan selama jam tenang)`));
      } else if (a.lastNotifiedAt !== undefined && now - a.lastNotifiedAt >= this.cfg.repeatIntervalMs) {
        out.push(this.notify(a, 'repeat', now, `[${this.label(a)}, ulang ke-${a.notifiedCount}] ${where(a.key)}: ${a.message}`));
      }
    }
    const summary = this.maybeSummary(now);
    if (summary) out.push(summary);
    return out;
  }

  private notify(a: Alert, kind: Notification['kind'], now: number, text: string): Notification {
    a.lastNotifiedAt = now;
    a.notifiedCount += 1;
    this.onChange?.(a);
    return { kind, alert: a, text };
  }

  private maybeSummary(now: number): Notification | null {
    const hour = this.cfg.summaryHour;
    if (hour === null) return null;
    const { day, hour: h } = this.local(now);
    if (!this.started) {
      this.started = true;
      // Started after today's summary time: do not send one for a day we only partly saw.
      if (h >= hour) this.lastSummaryDay = day;
    }
    if (h < hour || this.lastSummaryDay === day || this.inQuiet(now)) return null;
    this.lastSummaryDay = day;
    const since = now - DAY;
    const all = [...this.alerts.values()];
    const raised = all.filter((a) => a.raisedAt >= since).length;
    const resolved = all.filter((a) => a.resolvedAt !== undefined && a.resolvedAt >= since).length;
    const active = this.active();
    const lines = [`Ringkasan harian: ${raised} peringatan dalam 24 jam, ${resolved} selesai, ${active.length} masih aktif.`];
    for (const a of active) lines.push(`- ${where(a.key)}: ${a.message} (${a.status === 'acknowledged' ? 'diakui' : 'belum diakui'})`);
    return { kind: 'summary', text: lines.join('\n') };
  }
}

export interface DeviceSeen {
  id: string;
  lastSeenMs: number | null; // null: never reported yet, so not "offline"
  intervalMs: number;
}

// A device that has been silent for more than `missedIntervals` of its own interval.
export function findOfflineDevices(devices: readonly DeviceSeen[], now: number, missedIntervals = 3): string[] {
  return devices
    .filter((d) => d.lastSeenMs !== null && now - d.lastSeenMs > missedIntervals * d.intervalMs)
    .map((d) => d.id);
}
