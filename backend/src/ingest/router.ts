import type { CommandDispatcher } from '../commands/dispatcher.js';
import { ackSchema, eventSchema } from '../domain/command.js';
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
}

export type RouteResult = IngestResult | 'ack-applied' | 'ack-ignored' | 'event-stored';

// One entry point for everything a node publishes. Never throws.
export async function routeMessage(topic: string, payload: Buffer | string, d: RouterDeps): Promise<RouteResult> {
  const t = parseNodeTopic(topic);
  if (!t) return 'bad-topic';
  if (t.kind === 'reading') return handleReadingMessage(topic, payload, d.readings);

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
      return (await d.dispatcher.handleAck(t.deviceId, t.zoneId, ack.data)) ? 'ack-applied' : 'ack-ignored';
    }
    const ev = eventSchema.safeParse(raw);
    if (!ev.success) return 'invalid';
    await d.pumpLog.addPumpEvent(t.zoneId, ev.data.ts ?? Math.floor(d.now() / 1000), ev.data.kind, ev.data.reason);
    return 'event-stored';
  } catch {
    return 'store-error';
  }
}
