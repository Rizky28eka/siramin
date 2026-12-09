import { isStuck } from './reading.js';

// Pure anomaly rules for one zone at a time. Each rule raises once when it starts and resolves
// once when it stops, so the alert engine sees changes, not a repeat for every reading.
// Thresholds are configuration, not measurements: the defaults are examples until calibrated.
export type AnomalyType = 'stuck-sensor' | 'moisture-jump' | 'leak-suspected' | 'no-moisture-response';

export interface AnomalyAction {
  op: 'raise' | 'resolve';
  type: AnomalyType;
  zoneKey: string;
  message: string;
}

export interface AnomalyConfig {
  stuckWindow: number; // identical readings in a row that mean a stuck sensor
  jumpPoints: number; // change between consecutive readings, in moisture points, that is not plausible
  leakFlowLpm: number; // flow above this while the pump is idle is suspicious
  leakConsecutive: number; // readings in a row before flow counts as a leak
  responseWindowMs: number; // how long to wait for moisture to answer a watering run
  minRisePoints: number; // the rise that counts as an answer
  minRunMs: number; // shorter runs are too short to judge
}

export interface ZoneRef {
  deviceId: string;
  zoneId: number;
}

export interface ZoneReading {
  ts: number; // ms
  moisturePct: number;
  flowLpm: number;
}

export type PumpKind = 'start' | 'stop' | 'fault';

interface Pending {
  stopTs: number;
  runMs: number;
  baseline?: number;
  max?: number;
}

interface ZoneState {
  lastTs?: number;
  history: number[];
  prevMoisture?: number;
  idleFlowCount: number;
  running: boolean;
  startTs?: number;
  lastKind?: PumpKind;
  pending?: Pending;
  active: Set<AnomalyType>;
}

export class AnomalyDetector {
  private readonly zones = new Map<string, ZoneState>();

  constructor(private readonly cfg: AnomalyConfig) {}

  private state(z: ZoneRef): ZoneState {
    const k = `${z.deviceId}|${z.zoneId}`;
    let s = this.zones.get(k);
    if (!s) {
      s = { history: [], idleFlowCount: 0, running: false, active: new Set() };
      this.zones.set(k, s);
    }
    return s;
  }

  // After a restart the pump state comes from the last stored pump event.
  restorePump(z: ZoneRef, state: 'running' | 'idle'): void {
    this.state(z).running = state === 'running';
  }

  pumpEvent(z: ZoneRef, kind: PumpKind, ts: number): void {
    const s = this.state(z);
    if (kind === 'start') {
      s.running = true;
      s.startTs = ts;
    } else if (kind === 'stop') {
      if (s.running && s.startTs !== undefined && s.lastKind !== 'fault') {
        const runMs = ts - s.startTs;
        if (runMs >= this.cfg.minRunMs) s.pending = { stopTs: ts, runMs };
      }
      s.running = false;
      s.startTs = undefined;
    } else {
      // a fault: the run did not end by choice, so it is not judged against watering
      s.running = false;
      s.startTs = undefined;
    }
    s.lastKind = kind;
  }

  observe(z: ZoneRef, r: ZoneReading): AnomalyAction[] {
    const s = this.state(z);
    // A reading older than the newest one seen (a replay of old data) must not change the
    // history: it would look like a jump or a flat window that never happened.
    if (s.lastTs !== undefined && r.ts <= s.lastTs) return [];
    s.lastTs = r.ts;
    const out: AnomalyAction[] = [];
    const key = (t: AnomalyType) => ({ zoneKey: `${z.deviceId}|${z.zoneId}`, type: t });
    const set = (t: AnomalyType, on: boolean, message: string) => {
      if (on && !s.active.has(t)) {
        s.active.add(t);
        out.push({ op: 'raise', ...key(t), message });
      } else if (!on && s.active.has(t)) {
        s.active.delete(t);
        out.push({ op: 'resolve', ...key(t), message: '' });
      }
    };

    // stuck sensor: the same value for a whole window
    s.history.push(r.moisturePct);
    if (s.history.length > this.cfg.stuckWindow) s.history.shift();
    set('stuck-sensor', isStuck(s.history, this.cfg.stuckWindow), 'Sensor kelembapan diam: nilai yang sama terus-menerus');

    // implausible jump between consecutive readings
    if (s.prevMoisture !== undefined) {
      const jump = Math.abs(r.moisturePct - s.prevMoisture);
      set('moisture-jump', jump > this.cfg.jumpPoints, `Kelembapan berubah mendadak (${jump.toFixed(1)} poin dalam satu pembacaan)`);
    }
    s.prevMoisture = r.moisturePct;

    // flow while the pump is idle: a leak needs several readings in a row
    if (s.running) {
      s.idleFlowCount = 0;
      set('leak-suspected', false, '');
    } else if (r.flowLpm > this.cfg.leakFlowLpm) {
      s.idleFlowCount++;
      set('leak-suspected', s.idleFlowCount >= this.cfg.leakConsecutive, 'Ada aliran air saat pompa mati: kemungkinan kebocoran');
    } else {
      s.idleFlowCount = 0;
      set('leak-suspected', false, '');
    }

    // did moisture answer the last watering run?
    const p = s.pending;
    if (p) {
      if (p.baseline === undefined && r.ts >= p.stopTs) {
        p.baseline = r.moisturePct;
        p.max = r.moisturePct;
      } else if (p.baseline !== undefined) {
        p.max = Math.max(p.max ?? r.moisturePct, r.moisturePct);
      }
      if (p.baseline !== undefined && r.ts >= p.stopTs + this.cfg.responseWindowMs) {
        const rise = (p.max ?? p.baseline) - p.baseline;
        set('no-moisture-response', rise < this.cfg.minRisePoints, `Kelembapan tidak naik setelah penyiraman (naik ${rise.toFixed(1)} poin)`);
        s.pending = undefined;
      }
    }
    return out;
  }
}

// Example values. They are not calibrated: adjust them with real data before relying on them.
export const DEFAULT_ANOMALY_CONFIG: AnomalyConfig = {
  stuckWindow: 12, // 12 identical readings = 12 minutes at the default 60 s sampling
  jumpPoints: 30,
  leakFlowLpm: 0.5,
  leakConsecutive: 3,
  responseWindowMs: 30 * 60_000,
  minRisePoints: 3,
  minRunMs: 2 * 60_000,
};
