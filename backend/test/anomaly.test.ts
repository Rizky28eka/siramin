import { describe, expect, it } from 'vitest';
import { AnomalyDetector, type AnomalyAction } from '../src/domain/anomaly.js';

const MIN = 60_000;
const Z = { deviceId: 'node-1', zoneId: 1 };
const T0 = 1_700_000_000_000;

function rig(over: Partial<ConstructorParameters<typeof AnomalyDetector>[0]> = {}) {
  return new AnomalyDetector({
    stuckWindow: 12,
    jumpPoints: 30,
    leakFlowLpm: 0.5,
    leakConsecutive: 3,
    responseWindowMs: 30 * MIN,
    minRisePoints: 3,
    minRunMs: 2 * MIN,
    ...over,
  });
}
const raised = (a: AnomalyAction[]) => a.filter((x) => x.op === 'raise').map((x) => x.type);
const resolved = (a: AnomalyAction[]) => a.filter((x) => x.op === 'resolve').map((x) => x.type);

describe('stuck sensor', () => {
  it('raises when moisture repeats exactly for the whole window, and clears when it moves', () => {
    const d = rig();
    let last: AnomalyAction[] = [];
    for (let i = 0; i < 12; i++) last = d.observe(Z, { ts: T0 + i * MIN, moisturePct: 41.2, flowLpm: 0 });
    expect(raised(last)).toEqual(['stuck-sensor']);
    expect(resolved(d.observe(Z, { ts: T0 + 12 * MIN, moisturePct: 41.3, flowLpm: 0 }))).toEqual(['stuck-sensor']);
  });
  it('does not raise for a window that is almost, but not quite, flat', () => {
    const d = rig();
    let all: AnomalyAction[] = [];
    for (let i = 0; i < 12; i++) all = all.concat(d.observe(Z, { ts: T0 + i * MIN, moisturePct: i === 6 ? 41.3 : 41.2, flowLpm: 0 }));
    expect(raised(all)).toEqual([]);
  });
});

describe('implausible jump', () => {
  it('raises on a jump larger than the limit between two consecutive readings, and clears on the next normal one', () => {
    const d = rig();
    d.observe(Z, { ts: T0, moisturePct: 40, flowLpm: 0 });
    expect(raised(d.observe(Z, { ts: T0 + MIN, moisturePct: 75, flowLpm: 0 }))).toEqual(['moisture-jump']);
    expect(resolved(d.observe(Z, { ts: T0 + 2 * MIN, moisturePct: 74, flowLpm: 0 }))).toEqual(['moisture-jump']);
  });
  it('a change within the limit is normal, even a fast rise after watering', () => {
    const d = rig();
    d.observe(Z, { ts: T0, moisturePct: 20, flowLpm: 0 });
    expect(raised(d.observe(Z, { ts: T0 + MIN, moisturePct: 45, flowLpm: 0 }))).toEqual([]);
  });
});

describe('flow while the pump is off (possible leak)', () => {
  it('raises after several consecutive readings of flow with the pump idle, and clears when flow stops', () => {
    const d = rig();
    d.observe(Z, { ts: T0, moisturePct: 50, flowLpm: 1.2 });
    d.observe(Z, { ts: T0 + MIN, moisturePct: 50, flowLpm: 1.2 });
    expect(raised(d.observe(Z, { ts: T0 + 2 * MIN, moisturePct: 50, flowLpm: 1.2 }))).toEqual(['leak-suspected']);
    expect(resolved(d.observe(Z, { ts: T0 + 3 * MIN, moisturePct: 50, flowLpm: 0 }))).toEqual(['leak-suspected']);
  });
  it('a single reading of flow is noise, not a leak', () => {
    const d = rig();
    expect(raised([...d.observe(Z, { ts: T0, moisturePct: 50, flowLpm: 3 }), ...d.observe(Z, { ts: T0 + MIN, moisturePct: 50, flowLpm: 0 })])).toEqual([]);
  });
  it('flow while the pump runs is what it should be, not a leak', () => {
    const d = rig();
    d.pumpEvent(Z, 'start', T0 - MIN);
    let all: AnomalyAction[] = [];
    for (let i = 0; i < 5; i++) all = all.concat(d.observe(Z, { ts: T0 + i * MIN, moisturePct: 30, flowLpm: 2 }));
    expect(raised(all)).toEqual([]);
  });
  it('a stop event returns the pump to idle, so flow afterwards counts again', () => {
    const d = rig();
    d.pumpEvent(Z, 'start', T0);
    d.pumpEvent(Z, 'stop', T0 + MIN);
    let all: AnomalyAction[] = [];
    for (let i = 0; i < 3; i++) all = all.concat(d.observe(Z, { ts: T0 + (2 + i) * MIN, moisturePct: 30, flowLpm: 2 }));
    expect(raised(all)).toEqual(['leak-suspected']);
  });
});

describe('moisture does not respond to watering', () => {
  it('raises when a watering run of enough length did not raise moisture by the minimum after the window', () => {
    const d = rig();
    d.pumpEvent(Z, 'start', T0);
    d.pumpEvent(Z, 'stop', T0 + 5 * MIN);                   // ran 5 minutes
    d.observe(Z, { ts: T0 + 5 * MIN, moisturePct: 22, flowLpm: 0 });
    d.observe(Z, { ts: T0 + 15 * MIN, moisturePct: 23, flowLpm: 0 });
    const early = d.observe(Z, { ts: T0 + 20 * MIN, moisturePct: 23, flowLpm: 0 });
    expect(raised(early)).toEqual([]);                      // the window (30 min) is not over
    expect(raised(d.observe(Z, { ts: T0 + 36 * MIN, moisturePct: 23, flowLpm: 0 }))).toEqual(['no-moisture-response']);
  });
  it('does not raise when moisture rose enough, and says nothing about it', () => {
    const d = rig();
    d.pumpEvent(Z, 'start', T0);
    d.pumpEvent(Z, 'stop', T0 + 5 * MIN);
    d.observe(Z, { ts: T0 + 5 * MIN, moisturePct: 22, flowLpm: 0 });
    const out = d.observe(Z, { ts: T0 + 36 * MIN, moisturePct: 30, flowLpm: 0 });
    expect(raised(out)).toEqual([]);
  });
  it('a very short run is not judged, because it may have been too short to show', () => {
    const d = rig();
    d.pumpEvent(Z, 'start', T0);
    d.pumpEvent(Z, 'stop', T0 + MIN);                        // one minute
    d.observe(Z, { ts: T0 + MIN, moisturePct: 22, flowLpm: 0 });
    expect(raised(d.observe(Z, { ts: T0 + 40 * MIN, moisturePct: 22, flowLpm: 0 }))).toEqual([]);
  });
  it('a fault stop is not judged as watering', () => {
    const d = rig();
    d.pumpEvent(Z, 'start', T0);
    d.pumpEvent(Z, 'fault', T0 + 10 * MIN);
    d.pumpEvent(Z, 'stop', T0 + 10 * MIN);
    d.observe(Z, { ts: T0 + 10 * MIN, moisturePct: 22, flowLpm: 0 });
    expect(raised(d.observe(Z, { ts: T0 + 60 * MIN, moisturePct: 22, flowLpm: 0 }))).toEqual([]);
  });
});

describe('replayed old readings', () => {
  it('an old reading arriving later changes nothing', () => {
    const d = rig();
    d.observe(Z, { ts: T0 + 5 * MIN, moisturePct: 40, flowLpm: 0 });
    expect(d.observe(Z, { ts: T0, moisturePct: 90, flowLpm: 0 })).toEqual([]);   // would be a jump if counted
    expect(raised(d.observe(Z, { ts: T0 + 6 * MIN, moisturePct: 41, flowLpm: 0 }))).toEqual([]);
  });
});

describe('separation and state', () => {
  it('keeps every zone separate', () => {
    const d = rig();
    for (let i = 0; i < 12; i++) d.observe(Z, { ts: T0 + i * MIN, moisturePct: 41, flowLpm: 0 });
    const other = d.observe({ deviceId: 'node-1', zoneId: 2 }, { ts: T0 + 12 * MIN, moisturePct: 41, flowLpm: 0 });
    expect(raised(other)).toEqual([]);
  });
  it('a restored pump state is used after a restart (idle, so flow then counts)', () => {
    const d = rig();
    d.restorePump(Z, 'idle');
    let all: AnomalyAction[] = [];
    for (let i = 0; i < 3; i++) all = all.concat(d.observe(Z, { ts: T0 + i * MIN, moisturePct: 30, flowLpm: 2 }));
    expect(raised(all)).toEqual(['leak-suspected']);
  });
});
