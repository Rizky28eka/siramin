import type { Ack, PumpAction } from './command.js';

// requested: waiting to be published (or to be published again)
// delivered: published, waiting for the node's ack
// acknowledged / rejected: the node answered (final)
// expired: no ack after the last attempt (final, an alert is due)
// superseded: a newer command for the same zone replaced it (final, never retried)
export type CommandState = 'requested' | 'delivered' | 'acknowledged' | 'rejected' | 'expired' | 'superseded';

export interface CommandRecord {
  id: number;
  deviceId: string;
  zoneId: number;
  action: PumpAction;
  durationS?: number | undefined;
  state: CommandState;
  attempts: number;
  createdAt: number;
  deadline?: number | undefined;
  reason?: string | undefined;
  late?: boolean | undefined;
}

export interface TrackerOptions {
  ackTimeoutMs: number;
  maxAttempts: number;
  maxDurationS: number; // configured manual cap; the node enforces its own as well
  firstId: number; // seed ids from the clock so they keep increasing across restarts
}

export interface CreateInput {
  deviceId: string;
  zoneId: number;
  action: PumpAction;
  durationS?: number | undefined;
}

export type CreateResult = { ok: true; command: CommandRecord } | { ok: false; error: string };

const FINAL: ReadonlySet<CommandState> = new Set(['acknowledged', 'rejected', 'expired', 'superseded']);

// Pure bookkeeping, time passed in. Publishing and alerting are done by the caller using
// what create(), tick() and onAck() return; the node never depends on this for safety.
export class CommandTracker {
  private readonly commands = new Map<number, CommandRecord>();
  private nextId: number;

  constructor(private readonly opts: TrackerOptions) {
    this.nextId = opts.firstId;
  }

  create(input: CreateInput, now: number): CreateResult {
    if (input.action === 'on') {
      const d = input.durationS;
      if (d === undefined || !Number.isInteger(d) || d < 1) return { ok: false, error: 'an "on" command needs a duration of at least 1 second' };
      if (d > this.opts.maxDurationS) return { ok: false, error: `duration exceeds the configured maximum of ${this.opts.maxDurationS} s` };
    } else if (input.durationS !== undefined) {
      return { ok: false, error: `a "${input.action}" command has no duration` };
    }
    // A newer command replaces an older pending one of the same kind for the zone. Moving the
    // pump (on/off) and clearing a fault are separate kinds: asking to clear a fault must never
    // cancel the retries of an unacknowledged "off", nor the other way round.
    const kind = (a: PumpAction) => (a === 'clear-fault' ? 'maintenance' : 'motion');
    for (const c of this.commands.values()) {
      if (c.deviceId === input.deviceId && c.zoneId === input.zoneId && !FINAL.has(c.state) && kind(c.action) === kind(input.action)) {
        c.state = 'superseded';
      }
    }
    const command: CommandRecord = {
      id: this.nextId++,
      deviceId: input.deviceId,
      zoneId: input.zoneId,
      action: input.action,
      durationS: input.durationS,
      state: 'requested',
      attempts: 0,
      createdAt: now,
    };
    this.commands.set(command.id, command);
    return { ok: true, command };
  }

  get(id: number): CommandRecord | undefined {
    return this.commands.get(id);
  }

  list(state: CommandState): CommandRecord[] {
    return [...this.commands.values()].filter((c) => c.state === state);
  }

  markDelivered(id: number, now: number): void {
    const c = this.commands.get(id);
    if (!c || c.state !== 'requested') return;
    c.state = 'delivered';
    c.attempts += 1;
    c.deadline = now + this.opts.ackTimeoutMs;
  }

  // Returns the updated record, or null when the ack changes nothing (unknown id, wrong
  // device or zone, already final).
  onAck(deviceId: string, zoneId: number, ack: Ack): CommandRecord | null {
    const c = this.commands.get(ack.id);
    if (!c || c.deviceId !== deviceId || c.zoneId !== zoneId) return null;
    if (c.state === 'expired' && ack.status === 'accepted') {
      // The node did act on it after we gave up: record the truth, the pump may be running.
      c.state = 'acknowledged';
      c.late = true;
      return c;
    }
    if (FINAL.has(c.state)) return null;
    c.state = ack.status === 'accepted' ? 'acknowledged' : 'rejected';
    c.reason = ack.reason;
    c.deadline = undefined;
    return c;
  }

  // Commands whose ack is overdue: back to "requested" for another attempt, or expired
  // once maxAttempts is used up. Each expired command is returned exactly once.
  tick(now: number): { retry: CommandRecord[]; expired: CommandRecord[] } {
    const retry: CommandRecord[] = [];
    const expired: CommandRecord[] = [];
    // A command that has waited longer than every allowed attempt could take is dropped, not
    // sent late: an "on" delivered an hour after it was asked for would water at the wrong time.
    const maxAgeMs = this.opts.ackTimeoutMs * this.opts.maxAttempts;
    for (const c of this.commands.values()) {
      if (c.state === 'delivered' && c.deadline !== undefined && now >= c.deadline) {
        if (c.attempts < this.opts.maxAttempts) {
          c.state = 'requested';
          c.deadline = undefined;
          retry.push(c);
        } else {
          c.state = 'expired';
          c.deadline = undefined;
          expired.push(c);
        }
      } else if (c.state === 'requested' && now - c.createdAt >= maxAgeMs) {
        c.state = 'expired';
        expired.push(c);
      }
    }
    return { retry, expired };
  }
}
