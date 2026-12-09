import { describe, expect, it } from 'vitest';
import { GapDetector } from '../src/domain/gaps.js';

const k = { deviceId: 'node-1', zoneId: 1 };

describe('GapDetector', () => {
  it('starts a baseline on the first reading and is quiet while in order', () => {
    const d = new GapDetector();
    expect(d.observe(k, 10, 1000)).toEqual({ kind: 'first' });
    expect(d.observe(k, 11, 1060)).toEqual({ kind: 'in-order' });
    expect(d.observe(k, 12, 1120)).toEqual({ kind: 'in-order' });
  });

  it('reports the exact missing range when the sequence jumps forward', () => {
    const d = new GapDetector();
    d.observe(k, 1, 1000);
    d.observe(k, 2, 1060);
    expect(d.observe(k, 5, 1240)).toEqual({ kind: 'gap', from: 3, to: 4 });
    // after the gap the next reading is in order again
    expect(d.observe(k, 6, 1300)).toEqual({ kind: 'in-order' });
  });

  it('treats a repeat of the newest sequence as a duplicate and changes nothing', () => {
    const d = new GapDetector();
    d.observe(k, 1, 1000);
    d.observe(k, 2, 1060);
    expect(d.observe(k, 2, 1060)).toEqual({ kind: 'duplicate' });
    expect(d.observe(k, 3, 1120)).toEqual({ kind: 'in-order' });
  });

  it('an older sequence with an older time is a late buffered reading, not a reset', () => {
    const d = new GapDetector();
    d.observe(k, 1, 1000);
    d.observe(k, 2, 1060);
    d.observe(k, 5, 1240); // 3 and 4 missing
    expect(d.observe(k, 3, 1120)).toEqual({ kind: 'late', seq: 3 });
    // a late arrival does not move the baseline
    expect(d.observe(k, 6, 1300)).toEqual({ kind: 'in-order' });
  });

  it('a sequence that goes back while time moves on means the node restarted, not a gap', () => {
    const d = new GapDetector();
    d.observe(k, 40, 1000);
    d.observe(k, 41, 1060);
    expect(d.observe(k, 0, 5000)).toEqual({ kind: 'reset' });
    expect(d.observe(k, 1, 5060)).toEqual({ kind: 'in-order' });
  });

  it('keeps every zone and device separate', () => {
    const d = new GapDetector();
    d.observe({ deviceId: 'node-1', zoneId: 1 }, 1, 1000);
    expect(d.observe({ deviceId: 'node-1', zoneId: 2 }, 9, 1000)).toEqual({ kind: 'first' });
    expect(d.observe({ deviceId: 'node-2', zoneId: 1 }, 9, 1000)).toEqual({ kind: 'first' });
  });

  it('can be seeded from the last stored reading so a restart does not report old gaps again', () => {
    const d = new GapDetector();
    d.seed(k, 7, 1420);
    expect(d.observe(k, 8, 1480)).toEqual({ kind: 'in-order' });
    expect(d.observe(k, 10, 1600)).toEqual({ kind: 'gap', from: 9, to: 9 });
  });
});
