import type { AlertAction } from '../alerts/rules.js';
import type { GapTracker } from '../gaps/tracker.js';
import type { AnomalyAction, PumpKind, ZoneRef } from '../domain/anomaly.js';
import { actionsFromAck, actionsFromPumpEvent, actionsFromReading } from '../alerts/rules.js';
import type { CommandDispatcher } from '../commands/dispatcher.js';
import { ackSchema, eventSchema } from '../domain/command.js';
import { parseReading } from '../domain/reading.js';
import { handleReadingMessage, type IngestResult } from './handler.js';
import type { ReadingStore } from './store.js';
import { parseNodeTopic } from './topic.js';

export interface PumpLog {
  // ts in unix seconds
  addPumpEvent(zoneId: number, ts: number, kind: string, reason: string): Promise<void>;
}

export interface RouterDeps {
  readings: ReadingStore;
  pumpLog: PumpLog;
  dispatcher: CommandDispatcher;
  now: () => number; // ms
  // Optional: turn what arrives into alerts. A failure here never fails the ingest.
  alerts?: { apply(actions: AlertAction[]): Promise<void> };
  gaps?: Pick<GapTracker, 'observe'>;
  anomalies?: {
    observe(z: ZoneRef, r: { ts: number; moisturePct: number; flowLpm: number }): AnomalyAction[];
    pumpEvent(z: ZoneRef, kind: PumpKind, ts: number): void;
  };
  criticalMoisturePct?: number;
}

const FRESH_MS = 10 * 60_000; // a replayed old reading must not raise or clear alerts

async function applyAlerts(d: RouterDeps, actions: AlertAction[]): Promise<void> {
  if (!d.alerts || actions.length === 0) return;
  try {
    await d.alerts.apply(actions);
  } catch {
    // alerting is best effort; the data path comes first
  }
}

export type RouteResult = IngestResult | 'ack-applied' | 'ack-ignored' | 'event-stored';

// One entry point for everything a node publishes. Never throws.
export async function routeMessage(topic: string, payload: Buffer | string, d: RouterDeps): Promise<RouteResult> {
  const t = parseNodeTopic(topic);
  if (!t) return 'bad-topic';
  if (t.kind === 'reading') {
    const result = await handleReadingMessage(topic, payload, d.readings);
    if (result !== 'stored' && result !== 'duplicate') return result;
    const r = parseReading(JSON.parse(payload.toString()));
    if (!r) return result;
    if (d.gaps) {
      try {
        await d.gaps.observe(t.deviceId, t.zoneId, r.seq, r.ts);
      } catch {
        // gap tracking is best effort; the reading is already stored
      }
    }
    if (result === 'stored' && d.alerts && Math.abs(d.now() - r.ts * 1000) <= FRESH_MS) {
      await applyAlerts(d, actionsFromReading(t.deviceId, t.zoneId, r, { criticalMoisturePct: d.criticalMoisturePct ?? 15 }));
    }
    if (result === 'stored' && d.anomalies) {
      const acts = d.anomalies.observe({ deviceId: t.deviceId, zoneId: t.zoneId }, { ts: r.ts * 1000, moisturePct: r.moisturePct, flowLpm: r.flowLpm });
      await applyAlerts(d, acts.map((a) => ({ op: a.op, key: { type: a.type, deviceId: t.deviceId, zoneId: t.zoneId }, message: a.message }) as AlertAction));
    }
    return result;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(payload.toString());
  } catch {
    return 'bad-json';
  }
  try {
    if (t.kind === 'ack') {
      const ack = ackSchema.safeParse(raw);
      if (!ack.success) return 'invalid';
      const rec = await d.dispatcher.handleAck(t.deviceId, t.zoneId, ack.data);
      if (!rec) return 'ack-ignored';
      await applyAlerts(d, actionsFromAck(t.deviceId, t.zoneId, rec.state));
      return 'ack-applied';
    }
    const ev = eventSchema.safeParse(raw);
    if (!ev.success) return 'invalid';
    await d.pumpLog.addPumpEvent(t.zoneId, ev.data.ts ?? Math.floor(d.now() / 1000), ev.data.kind, ev.data.reason);
    await applyAlerts(d, actionsFromPumpEvent(t.deviceId, t.zoneId, ev.data));
    if (d.anomalies && (ev.data.kind === 'start' || ev.data.kind === 'stop' || ev.data.kind === 'fault')) {
      d.anomalies.pumpEvent({ deviceId: t.deviceId, zoneId: t.zoneId }, ev.data.kind, (ev.data.ts ?? Math.floor(d.now() / 1000)) * 1000);
    }
    return 'event-stored';
  } catch {
    return 'store-error';
  }
}
