import type { Pool } from 'pg';
import { AlertService } from '../../src/alerts/service.js';
import { PgAlertStore } from '../../src/alerts/pg-store.js';
import { actionForExpiredCommand } from '../../src/alerts/rules.js';
import { AutoIrrigation } from '../../src/auto/controller.js';
import { CommandDispatcher } from '../../src/commands/dispatcher.js';
import { pgWaterGuard } from '../../src/commands/water.js';
import { CommandTracker } from '../../src/domain/command-tracker.js';
import { AnomalyDetector, DEFAULT_ANOMALY_CONFIG } from '../../src/domain/anomaly.js';
import { restorePumpStates } from '../../src/anomaly/restore.js';
import { PgPumpLog } from '../../src/ingest/pump-log.js';
import { routeMessage, type RouterDeps } from '../../src/ingest/router.js';
import { PgReadingStore } from '../../src/ingest/store.js';
import { GapTracker, PgGapStore } from '../../src/gaps/tracker.js';
import { NodeProcess, type NodeOutput } from './node-process.js';

// The simulated world: a sensor node (the real firmware logic, as a process), a broker link that can
// be cut, a field model (soil drying and wetting, flow, tank), and the real server (database,
// dispatcher, auto irrigation, alerts, routing) on a simulated clock. Time moves in 1-second steps.

export const DEVICE = 'node-1';
export const ZONE = 1;
const TOPIC_BASE = `siramin/${DEVICE}/zone/${ZONE}`;
const UTC_OFFSET_MIN = 420;

export interface FieldModel {
  moisturePct: number;
  dryPerHour: number; // soil loses this much per hour when not watered
  wetPerMinute: number; // soil gains this much per minute while water flows
  flowLpm: number; // flow when the pump runs and the line is open
  lineOpen: boolean; // false = pump runs but no water comes out (blocked line)
  sensor: 'ok' | 'lost' | 'stuck';
  tankEmpty: boolean;
}

export interface Command {
  id: number;
  action: 'on' | 'off' | 'clear-fault';
  durationS?: number;
}

export class World {
  t = 0; // seconds since start
  readonly startMs: number;
  link = true;
  reboot = false;
  dropCommandsWhileDown = false;
  field: FieldModel = { moisturePct: 25, dryPerHour: 0, wetPerMinute: 3, flowLpm: 2, lineOpen: true, sensor: 'ok', tankEmpty: false };
  pumpRelay = false; // whether the pump is physically running this second
  pulseFraction = 0;
  stuckValue = 0;
  readonly toNode: Array<{ topic: string; payload: string }> = [];
  readonly nodeLog: Array<{ t: number; out: NodeOutput }> = [];
  readonly notes: string[] = [];
  readonly errors: unknown[] = [];
  readonly serverDown = { value: false };

  node: NodeProcess;
  pool: Pool;
  server!: ServerSide;

  constructor(pool: Pool, startUnixMs: number) {
    this.pool = pool;
    this.startMs = startUnixMs;
    this.node = new NodeProcess();
  }

  now = (): number => this.startMs + this.t * 1000;

  async startServer(): Promise<void> {
    this.server = await ServerSide.create(this);
  }

  // Simulates a restart of the server process: the database and the broker survive, memory does not.
  async restartServer(): Promise<void> {
    this.server = await ServerSide.create(this);
  }

  sendCommand(c: Command): void {
    const payload: Record<string, unknown> = { id: c.id, action: c.action };
    if (c.action === 'on') payload.durationS = c.durationS;
    this.toNode.push({ topic: `siramin/${DEVICE}/cmd/zone/${ZONE}/pump`, payload: JSON.stringify(payload) });
  }

  // Moves the world forward one second.
  async step(): Promise<NodeOutput> {
    this.t += 1;
    // the field: water flows only when the pump really runs and the line is open
    const flowing = this.pumpRelay && this.field.lineOpen && !this.field.tankEmpty;
    if (flowing) {
      this.field.moisturePct = Math.min(100, this.field.moisturePct + this.field.wetPerMinute / 60);
      this.pulseFraction += (this.field.flowLpm * 450) / 60;
    } else {
      this.field.moisturePct = Math.max(0, this.field.moisturePct - this.field.dryPerHour / 3600);
    }
    const pulses = Math.floor(this.pulseFraction);
    if (this.field.sensor === 'ok') this.stuckValue = this.field.moisturePct;
    const moisture = this.field.sensor === 'lost' ? null : this.field.sensor === 'stuck' ? this.stuckValue : this.field.moisturePct;

    if (!this.link && this.dropCommandsWhileDown) this.toNode.length = 0;
    let cmd: string | null = null;
    if (this.link && this.toNode.length > 0) cmd = this.toNode.shift()!.payload;

    const out = await this.node.step({
      t: this.t * 1000,
      unix: Math.floor(this.now() / 1000),
      reboot: this.reboot,
      link: this.link,
      moisture,
      flowPulses: pulses,
      tankEmpty: this.field.tankEmpty,
      cmd,
    });
    this.reboot = false;
    this.nodeLog.push({ t: this.t, out });
    this.pumpRelay = out.pump;

    // node -> server: only what was published (the broker link decides that on the device)
    for (const m of out.published) {
      const topic = `${TOPIC_BASE}/${m.topic}`;
      if (this.serverDown.value) continue; // a dead server hears nothing
      await routeMessage(topic, m.payload, this.server.deps).catch((e) => this.errors.push(e));
    }
    if (!this.serverDown.value) await this.server.tick(this.t);
    return out;
  }

  // Delivers queued server -> node messages on the next step (called by the scenario).
  pendingCommands(): number {
    return this.toNode.length;
  }

  async close(): Promise<void> {
    await this.server?.flush();
    this.node.close();
  }
}

// The server side, built the way server.ts builds it, on the simulated clock.
export class ServerSide {
  deps!: RouterDeps;
  tracker!: CommandTracker;
  dispatcher!: CommandDispatcher;
  alerts!: AlertService;
  auto!: AutoIrrigation;
  gaps!: GapTracker;
  notes: string[] = [];

  static async create(w: World): Promise<ServerSide> {
    const s = new ServerSide();
    const pool = w.pool;
    const log = new PgPumpLog(pool);
    s.tracker = new CommandTracker({ ackTimeoutMs: 15_000, maxAttempts: 3, maxDurationS: 300, firstId: 1000 });
    s.alerts = new AlertService({
      config: { repeatIntervalMs: 30 * 60_000, utcOffsetMin: UTC_OFFSET_MIN, summaryHour: null },
      store: new PgAlertStore(pool),
      notifier: { notify: async (t) => (s.notes.push(t), 1) },
      now: w.now,
      onError: (e) => w.errors.push(e),
    });
    await s.alerts.init();
    s.dispatcher = new CommandDispatcher({
      tracker: s.tracker,
      publish: async (topic, payload) => { w.toNode.push({ topic, payload }); },
      audit: log,
      now: w.now,
      onAlert: (c) => void s.alerts.apply([actionForExpiredCommand(c)]),
      waterGuard: pgWaterGuard(pool, UTC_OFFSET_MIN, w.now),
      onError: (e) => w.errors.push(e),
    });
    s.gaps = new GapTracker({ store: new PgGapStore(pool), notifier: null, onError: (e) => w.errors.push(e) });
    await s.gaps.init();
    const anomalies = new AnomalyDetector(DEFAULT_ANOMALY_CONFIG);
    await restorePumpStates(pool, anomalies);
    s.auto = new AutoIrrigation({
      pool, tracker: s.tracker, request: (i, a) => s.dispatcher.request(i, a), now: w.now, offsetMin: UTC_OFFSET_MIN,
      freshMaxAgeMs: 3 * 60_000, onError: (e) => w.errors.push(e),
    });
    await s.auto.init();
    s.deps = {
      readings: new PgReadingStore(pool), pumpLog: log, dispatcher: s.dispatcher, now: w.now,
      alerts: s.alerts, gaps: s.gaps, anomalies, criticalMoisturePct: 15,
    };
    s.deps.alerts = s.alerts;
    return s;
  }

  // Server schedules, on the simulated clock (seconds since start).
  async tick(t: number): Promise<void> {
    if (t % 2 === 0) await this.dispatcher.tick();
    if (t % 5 === 0) await this.auto.tick();
    if (t % 10 === 0) await this.alerts.tick();
    if (t % 30 === 0) await this.auto.tickSchedules();
  }

  async flush(): Promise<void> {
    await this.alerts.flush();
    await this.gaps.flush();
  }
}
