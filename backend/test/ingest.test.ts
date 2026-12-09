import { describe, expect, it } from 'vitest';
import { handleReadingMessage } from '../src/ingest/handler.js';
import { parseReadingTopic } from '../src/ingest/topic.js';
import type { ReadingStore } from '../src/ingest/store.js';

const good = { seq: 1, ts: 1_700_000_000, moisturePct: 40, tempC: 25, humidityPct: 60, flowLpm: 0, tankEmpty: false };
const T = 'siramin/node-1/zone/2/reading';

function memStore(fail = false): ReadingStore & { rows: string[] } {
  const rows: string[] = [];
  return {
    rows,
    async save(d, z, r) {
      if (fail) throw new Error('db down');
      const k = `${d}|${z}|${r.ts}|${r.seq}`;
      if (rows.includes(k)) return false;
      rows.push(k);
      return true;
    },
  };
}

describe('parseReadingTopic', () => {
  it('parses a valid topic', () => {
    expect(parseReadingTopic(T)).toEqual({ deviceId: 'node-1', zoneId: 2 });
  });
  it.each(['siramin/a/zone/x/reading', 'other/a/zone/1/reading', 'siramin/a/zone/1/cmd', 'siramin/a/b/zone/1/reading', 'siramin//zone/1/reading'])(
    'rejects %s',
    (t) => expect(parseReadingTopic(t)).toBeNull(),
  );
});

describe('handleReadingMessage', () => {
  it('stores a valid reading once', async () => {
    const s = memStore();
    expect(await handleReadingMessage(T, JSON.stringify(good), s)).toBe('stored');
    expect(await handleReadingMessage(T, JSON.stringify(good), s)).toBe('duplicate');
    expect(s.rows).toHaveLength(1);
  });
  it('rejects bad topic, bad json and out-of-range values without storing', async () => {
    const s = memStore();
    expect(await handleReadingMessage('x/y', '{}', s)).toBe('bad-topic');
    expect(await handleReadingMessage(T, '{nope', s)).toBe('bad-json');
    expect(await handleReadingMessage(T, JSON.stringify({ ...good, moisturePct: 140 }), s)).toBe('invalid');
    expect(s.rows).toHaveLength(0);
  });
  it('reports a store failure instead of throwing', async () => {
    expect(await handleReadingMessage(T, JSON.stringify(good), memStore(true))).toBe('store-error');
  });
});
