import { describe, expect, it } from 'vitest';
import { estimateDrying, type MoistureSample } from '../src/domain/drying.js';

const H = 3_600_000;
const T0 = 1_700_000_000_000;
// one sample every 30 minutes
const series = (values: number[], startTs = T0) => values.map((v, i) => ({ ts: startTs + i * 30 * 60_000, moisturePct: v }));
const opts = { onBelowPct: 30, minSamples: 12, minSpanMs: 2 * H, riseThreshold: 2 };

describe('estimateDrying (advisory only)', () => {
  it('estimates the hours until the threshold from a clean dry-down', () => {
    // falls 1 point per hour: 0.5 per 30-minute sample, 13 samples, from 40 to 34
    const vals = Array.from({ length: 13 }, (_, i) => 40 - i * 0.5);
    const e = estimateDrying(series(vals), opts);
    expect(e.status).toBe('estimate');
    if (e.status !== 'estimate') return;
    expect(e.ratePerHour).toBeCloseTo(-1, 1);
    expect(e.hoursToThreshold).toBeCloseTo(4, 1);            // from 34 down to 30 at 1/h
    expect(e.confidence).toBe('medium');                      // a perfect line is good, not proof
    expect(e.note).toContain('Saran');
    expect(e.note).toContain('tidak diterapkan otomatis');
  });

  it('ignores everything before the last rise (watering or rain)', () => {
    const before = [30, 28, 26, 24, 22];                       // old, dry
    const after = Array.from({ length: 12 }, (_, i) => 48 - i * 0.5);  // watered, then drying at 1/h
    const e = estimateDrying(series([...before, ...after]), opts);
    expect(e.status).toBe('estimate');
    if (e.status !== 'estimate') return;
    expect(e.ratePerHour).toBeCloseTo(-1, 1);
  });

  it('says so when the soil is not drying, instead of inventing a rate', () => {
    const flat = Array.from({ length: 16 }, () => 42);
    expect(estimateDrying(series(flat), opts)).toEqual({ status: 'not-drying', note: expect.any(String) });
  });

  it('refuses with too little data: few samples, or too short a span', () => {
    expect(estimateDrying(series([40, 39, 38]), opts)).toMatchObject({ status: 'insufficient-data' });
    const quick = Array.from({ length: 12 }, (_, i) => ({ ts: T0 + i * 60_000, moisturePct: 40 - i * 0.1 })); // 11 minutes
    expect(estimateDrying(quick, opts)).toMatchObject({ status: 'insufficient-data' });
  });

  it('is already at the threshold when moisture is at or below it', () => {
    const vals = Array.from({ length: 12 }, (_, i) => 31 - i * 0.2);
    const e = estimateDrying(series(vals), opts);
    expect(e.status).toBe('estimate');
    if (e.status !== 'estimate') return;
    expect(e.hoursToThreshold).toBe(0);
  });

  it('a noisy dry-down gets low confidence', () => {
    const vals = Array.from({ length: 16 }, (_, i) => 40 - i * 0.5 + (i % 2 ? 1.2 : -1.2));
    const e = estimateDrying(series(vals), opts);
    expect(e.status).toBe('estimate');
    if (e.status !== 'estimate') return;
    expect(e.confidence).toBe('low');
  });

  it('samples given out of time order are sorted first', () => {
    const vals = Array.from({ length: 13 }, (_, i) => 40 - i * 0.5);
    const shuffled: MoistureSample[] = series(vals).reverse();
    expect(estimateDrying(shuffled, opts).status).toBe('estimate');
  });
});
