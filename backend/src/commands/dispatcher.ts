import { buildCommandMessage, type Ack } from '../domain/command.js';
import type { CommandRecord, CommandTracker, CreateInput } from '../domain/command-tracker.js';

export type { CreateInput };

export interface AuditSink {
  add(actor: string, action: string, detail: unknown): Promise<void>;
}

// Water already used today in a zone, its daily cap (null = no cap), and whether it is in service.
export type WaterGuard = (zoneId: number) => Promise<{ usedL: number; capL: number | null; enabled: boolean }>;

export interface DispatcherDeps {
  tracker: CommandTracker;
  publish: (topic: string, payload: string) => Promise<void>;
  audit: AuditSink;
  now: () => number;
  onAlert: (c: CommandRecord) => void;
  waterGuard?: WaterGuard;
  onError?: (err: unknown) => void;
}

export type RequestResult = { ok: true; command: CommandRecord } | { ok: false; error: string };

// Connects the pure tracker to the broker and the audit log. Pump safety never depends on
// it: the node enforces its own limits and expires every command by itself.
export class CommandDispatcher {
  constructor(private readonly d: DispatcherDeps) {}

  async request(input: CreateInput, actor: string): Promise<RequestResult> {
    if (input.action === 'on' && this.d.waterGuard) {
      try {
        const { usedL, capL, enabled } = await this.d.waterGuard(input.zoneId);
        if (!enabled) {
          const error = 'zone is switched off for maintenance';
          await this.safeAudit(actor, 'pump.command.refused', { ...input, error });
          return { ok: false, error };
        }
        if (capL !== null && usedL >= capL) {
          const error = `daily water cap reached (${usedL.toFixed(1)} of ${capL} L)`;
          await this.safeAudit(actor, 'pump.command.refused', { ...input, error });
          return { ok: false, error };
        }
      } catch (err) {
        this.d.onError?.(err);
        const error = 'could not check the daily water cap';
        await this.safeAudit(actor, 'pump.command.refused', { ...input, error }); // fail closed
        return { ok: false, error };
      }
    }
    const created = this.d.tracker.create(input, this.d.now());
    if (!created.ok) {
      await this.safeAudit(actor, 'pump.command.refused', { ...input, error: created.error });
      return created;
    }
    const c = created.command;
    await this.safeAudit(actor, 'pump.command.request', { id: c.id, ...input });
    await this.publishOne(c); // on failure it stays "requested" and tick() tries again
    return { ok: true, command: c };
  }

  async handleAck(deviceId: string, zoneId: number, ack: Ack): Promise<CommandRecord | null> {
    const c = this.d.tracker.onAck(deviceId, zoneId, ack);
    if (c) {
      await this.safeAudit(deviceId, `pump.command.${c.state}`, { id: c.id, reason: c.reason, late: c.late });
    }
    return c;
  }

  // Call every few seconds.
  async tick(): Promise<void> {
    const { expired } = this.d.tracker.tick(this.d.now());
    for (const c of expired) {
      await this.safeAudit('server', 'pump.command.expired', { id: c.id, attempts: c.attempts });
      this.d.onAlert(c);
    }
    for (const c of this.d.tracker.list('requested')) await this.publishOne(c);
  }

  private async publishOne(c: CommandRecord): Promise<void> {
    try {
      const m = buildCommandMessage(c);
      await this.d.publish(m.topic, m.payload);
      this.d.tracker.markDelivered(c.id, this.d.now());
    } catch (err) {
      this.d.onError?.(err);
    }
  }

  private async safeAudit(actor: string, action: string, detail: unknown): Promise<void> {
    try {
      await this.d.audit.add(actor, action, detail);
    } catch (err) {
      this.d.onError?.(err);
    }
  }
}
