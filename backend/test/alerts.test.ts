import { describe, expect, it } from 'vitest';
import { AlertEngine, findOfflineDevices, type AlertKey } from '../src/domain/alerts.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// 2026-12-09 00:00 UTC; with utcOffsetMin 0 the local hour equals the UTC hour.
const D0 = Date.UTC(2026, 11, 9, 0, 0, 0);
const at = (h: number, m = 0) => D0 + h * HOUR + m * MIN;

const cfg = { repeatIntervalMs: 30 * MIN, utcOffsetMin: 0, quietHours: { startHour: 22, endHour: 6 }, summaryHour: 7 };
const tank: AlertKey = { type: 'tank-empty', deviceId: 'node-1', zoneId: 1 };
const moisture: AlertKey = { type: 'critical-moisture', deviceId: 'node-1', zoneId: 1 };

describe('raising and resolving', () => {
  it('sends one message when raised and none when the same condition is reported again', () => {
    const e = new AlertEngine(cfg);
    const first = e.raise(tank, 'Tangki kosong', at(10));
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: 'raised' });
    expect(first[0]!.text).toContain('KRITIS');
    expect(e.raise(tank, 'Tangki kosong', at(10, 1))).toEqual([]);
    expect(e.raise(tank, 'Tangki kosong', at(10, 2))).toEqual([]);
    expect(e.active()).toHaveLength(1);
  });

  it('sends a resolved message and allows a later new alert', () => {
    const e = new AlertEngine(cfg);
    e.raise(tank, 'Tangki kosong', at(10));
    const done = e.resolve(tank, at(11));
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ kind: 'resolved' });
    expect(e.active()).toHaveLength(0);
    expect(e.resolve(tank, at(11, 5))).toEqual([]); // nothing left to resolve
    expect(e.raise(tank, 'Tangki kosong lagi', at(12))).toHaveLength(1);
  });

  it('separates alerts by type, device and zone', () => {
    const e = new AlertEngine(cfg);
    e.raise(tank, 'a', at(10));
    expect(e.raise({ ...tank, zoneId: 2 }, 'b', at(10))).toHaveLength(1);
    expect(e.raise({ ...tank, deviceId: 'node-2' }, 'c', at(10))).toHaveLength(1);
    expect(e.raise({ ...tank, type: 'no-flow' }, 'd', at(10))).toHaveLength(1);
  });
});

describe('repeat and acknowledge', () => {
  it('repeats an unacknowledged alert at the repeat interval, not every minute', () => {
    const e = new AlertEngine(cfg);
    e.raise(tank, 'Tangki kosong', at(10));
    expect(e.tick(at(10, 29))).toEqual([]);
    const r = e.tick(at(10, 30));
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ kind: 'repeat' });
    expect(e.tick(at(10, 31))).toEqual([]);
    expect(e.tick(at(11, 0))).toHaveLength(1);
  });

  it('stops repeating once acknowledged, and still reports the resolution', () => {
    const e = new AlertEngine(cfg);
    e.raise(tank, 'Tangki kosong', at(10));
    const id = e.active()[0]!.id;
    expect(e.acknowledge(id, 'operator:ani', at(10, 5))?.status).toBe('acknowledged');
    expect(e.tick(at(12))).toEqual([]);
    expect(e.resolve(tank, at(13))[0]).toMatchObject({ kind: 'resolved' });
    expect(e.acknowledge(id, 'operator:ani', at(14))).toBeNull(); // already resolved
  });
});

describe('quiet hours', () => {
  it('delivers a critical alert at night immediately', () => {
    const e = new AlertEngine(cfg);
    expect(e.raise(tank, 'Tangki kosong', at(23))).toHaveLength(1);
    expect(e.tick(at(23, 30))).toHaveLength(1); // and keeps repeating
  });

  it('holds a warning during quiet hours and delivers it when they end, if still active', () => {
    const e = new AlertEngine(cfg);
    expect(e.raise(moisture, 'Tanah sangat kering', at(23))).toEqual([]);
    expect(e.tick(at(3))).toEqual([]);
    const morning = e.tick(at(6));
    expect(morning).toHaveLength(1);
    expect(morning[0]).toMatchObject({ kind: 'raised' });
    expect(e.tick(at(6, 1))).toEqual([]);
  });

  it('never sends a warning that resolved by itself during quiet hours', () => {
    const e = new AlertEngine(cfg);
    e.raise(moisture, 'Tanah sangat kering', at(23));
    expect(e.resolve(moisture, at(2))).toEqual([]);
    expect(e.tick(at(6))).toEqual([]);
  });

  it('handles a window that does not wrap midnight and the no-quiet case', () => {
    const day = new AlertEngine({ ...cfg, quietHours: { startHour: 12, endHour: 14 } });
    expect(day.raise(moisture, 'x', at(13))).toEqual([]);
    expect(day.raise({ ...moisture, zoneId: 9 }, 'y', at(11, 59))).toHaveLength(1);
    const none = new AlertEngine({ ...cfg, quietHours: undefined });
    expect(none.raise(moisture, 'x', at(3))).toHaveLength(1);
  });

  it('uses the configured UTC offset for the local hour', () => {
    const wib = new AlertEngine({ ...cfg, utcOffsetMin: 420 }); // UTC+7
    expect(wib.raise(moisture, 'x', at(16))).toEqual([]);       // 23:00 local: quiet
    expect(wib.raise({ ...moisture, zoneId: 2 }, 'y', at(4))).toHaveLength(1); // 11:00 local
  });
});

describe('daily summary', () => {
  it('is sent once per local day at or after the summary hour', () => {
    const e = new AlertEngine(cfg);
    e.tick(at(1)); // start of the engine, before the summary hour
    e.raise(tank, 'Tangki kosong', at(2));
    e.resolve(tank, at(3));
    e.raise(moisture, 'Tanah kering', at(4)); // held (quiet), still active
    expect(e.tick(at(6, 59)).filter((n) => n.kind === 'summary')).toEqual([]);
    const s = e.tick(at(7)).filter((n) => n.kind === 'summary');
    expect(s).toHaveLength(1);
    expect(s[0]!.text).toContain('Ringkasan');
    expect(e.tick(at(8)).filter((n) => n.kind === 'summary')).toEqual([]);
    expect(e.tick(at(7) + DAY).filter((n) => n.kind === 'summary')).toHaveLength(1);
  });

  it('does not send a summary right after a restart late in the day', () => {
    const e = new AlertEngine(cfg);
    expect(e.tick(at(15)).filter((n) => n.kind === 'summary')).toEqual([]);
  });

  it('is off when summaryHour is null', () => {
    const e = new AlertEngine({ ...cfg, summaryHour: null });
    e.tick(at(1));
    expect(e.tick(at(9)).filter((n) => n.kind === 'summary')).toEqual([]);
  });
});

describe('findOfflineDevices', () => {
  it('flags devices silent for more than three intervals, and only those seen before', () => {
    const now = 1_000_000;
    const devs = [
      { id: 'a', lastSeenMs: now - 3 * 60_000, intervalMs: 60_000 }, // exactly 3 intervals: not yet
      { id: 'b', lastSeenMs: now - 3 * 60_000 - 1, intervalMs: 60_000 },
      { id: 'c', lastSeenMs: null, intervalMs: 60_000 }, // never seen: registered, not offline
      { id: 'd', lastSeenMs: now - 10_000, intervalMs: 60_000 },
    ];
    expect(findOfflineDevices(devs, now)).toEqual(['b']);
  });
});

describe('persistence hooks', () => {
  it('reports every change so it can be stored, and can be restored after a restart', () => {
    const seen: string[] = [];
    const e = new AlertEngine(cfg, (a) => seen.push(`${a.id}:${a.status}:${a.notifiedCount}`));
    e.raise(tank, 'Tangki kosong', at(10));
    const id = e.active()[0]!.id;
    e.acknowledge(id, 'operator:ani', at(10, 5));
    e.resolve(tank, at(11));
    expect(seen).toEqual(['1:raised:0', '1:raised:1', '1:acknowledged:1', '1:resolved:1']);

    // a fresh engine after a restart: the active alert is back, with its repeat clock, ids keep growing
    const e2 = new AlertEngine(cfg);
    e2.restore([{ ...e.active()[0], id: 7, key: tank, severity: 'critical', status: 'raised', message: 'Tangki kosong', raisedAt: at(9), notifiedCount: 1, lastNotifiedAt: at(10), held: false }], 8);
    expect(e2.active()).toHaveLength(1);
    expect(e2.raise(tank, 'Tangki kosong', at(10, 5))).toEqual([]);        // still the same alert
    expect(e2.tick(at(10, 30))[0]).toMatchObject({ kind: 'repeat' });      // repeat interval honoured
    e2.resolve(tank, at(12));
    e2.raise(moisture, 'x', at(13));
    expect(e2.active()[0]!.id).toBe(8);
  });
});
