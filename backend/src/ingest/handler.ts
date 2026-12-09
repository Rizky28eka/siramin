import { parseReading } from '../domain/reading.js';
import { parseReadingTopic } from './topic.js';
import type { ReadingStore } from './store.js';

export type IngestResult = 'stored' | 'duplicate' | 'bad-topic' | 'bad-json' | 'invalid' | 'store-error';

// Validates one MQTT message and stores it. Never throws: a bad payload is rejected, not stored.
export async function handleReadingMessage(
  topic: string,
  payload: Buffer | string,
  store: ReadingStore,
): Promise<IngestResult> {
  const t = parseReadingTopic(topic);
  if (!t) return 'bad-topic';
  let raw: unknown;
  try {
    raw = JSON.parse(payload.toString());
  } catch {
    return 'bad-json';
  }
  const reading = parseReading(raw);
  if (!reading) return 'invalid';
  try {
    return (await store.save(t.deviceId, t.zoneId, reading)) ? 'stored' : 'duplicate';
  } catch {
    return 'store-error';
  }
}
