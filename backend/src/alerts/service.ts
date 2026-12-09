import { AlertEngine, type Alert, type AlertConfig, type Notification } from '../domain/alerts.js';
import type { AlertAction } from './rules.js';

export interface AlertStore {
  save(a: Alert): Promise<void>;
  loadActive(): Promise<{ active: Alert[]; nextId: number }>;
}

export interface Notifier {
  notify(text: string): Promise<number>;
}

export interface AlertServiceDeps {
  config: AlertConfig;
  store: AlertStore;
  notifier: Notifier | null; // null: Telegram off, alerts are still tracked and stored
  now: () => number;
  onError: (err: unknown) => void;
}

// Runs the alert engine, writes every change to the store (in order) and sends the
// notifications. A failing store or notifier is reported, never allowed to stop the system.
export class AlertService {
  private readonly engine: AlertEngine;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly d: AlertServiceDeps) {
    this.engine = new AlertEngine(d.config, (a) => this.persist(a));
  }

  async init(): Promise<void> {
    const { active, nextId } = await this.d.store.loadActive();
    this.engine.restore(active, nextId);
  }

  async apply(actions: readonly AlertAction[]): Promise<void> {
    for (const a of actions) {
      const n = a.op === 'raise' ? this.engine.raise(a.key, a.message, this.d.now()) : this.engine.resolve(a.key, this.d.now());
      await this.send(n);
    }
  }

  async tick(): Promise<void> {
    await this.send(this.engine.tick(this.d.now()));
  }

  acknowledge(id: number, by: string): Alert | null {
    return this.engine.acknowledge(id, by, this.d.now());
  }

  active(): Alert[] {
    return this.engine.active();
  }

  flush(): Promise<void> {
    return this.writes;
  }

  private persist(a: Alert): void {
    const snapshot: Alert = { ...a, key: { ...a.key } }; // the engine keeps mutating its own copy
    this.writes = this.writes.then(() => this.d.store.save(snapshot)).catch((err) => this.d.onError(err));
  }

  private async send(ns: readonly Notification[]): Promise<void> {
    if (!this.d.notifier) return;
    for (const n of ns) {
      try {
        await this.d.notifier.notify(n.text);
      } catch (err) {
        this.d.onError(err);
      }
    }
  }
}
