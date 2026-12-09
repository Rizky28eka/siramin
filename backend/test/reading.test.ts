import { describe, expect, it } from 'vitest';
import { isStuck, parseReading } from '../src/domain/reading.js';

const ok = { seq: 1, ts: 1765000000, moisturePct: 40, tempC: 28, humidityPct: 70, flowLpm: 1.2, tankEmpty: false };

describe('parseReading', () => {
  it('accepts a valid reading', () => {
    expect(parseReading(ok)).toEqual(ok);
  });
  it('rejects moisture above 100', () => {
    expect(parseReading({ ...ok, moisturePct: 120 })).toBeNull();
  });
  it('rejects a missing field and non-objects', () => {
    expect(parseReading({ seq: 1 })).toBeNull();
    expect(parseReading('x')).toBeNull();
  });
});

describe('isStuck', () => {
  it('flags a constant tail', () => {
    expect(isStuck(Array(12).fill(33))).toBe(true);
  });
  it('does not flag short or varying series', () => {
    expect(isStuck([1, 1, 1])).toBe(false);
    expect(isStuck([...Array(11).fill(33), 34])).toBe(false);
  });
});
