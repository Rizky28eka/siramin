import { describe, expect, it } from 'vitest';
import { daysBetween, percentChange, previousPeriod, summarizeWater } from '../src/domain/water.js';

describe('period arithmetic', () => {
  it('counts days inclusively', () => {
    expect(daysBetween('2026-12-01', '2026-12-07')).toBe(7);
    expect(daysBetween('2026-12-09', '2026-12-09')).toBe(1);
  });
  it('rejects a reversed or malformed range', () => {
    expect(() => daysBetween('2026-12-09', '2026-12-01')).toThrow();
    expect(() => daysBetween('09-12-2026', '2026-12-10')).toThrow();
  });
  it('the comparison period is the same length, right before', () => {
    expect(previousPeriod('2026-12-08', '2026-12-09')).toEqual({ from: '2026-12-06', to: '2026-12-07' });
    expect(previousPeriod('2026-12-09', '2026-12-09')).toEqual({ from: '2026-12-08', to: '2026-12-08' });
    expect(previousPeriod('2026-03-01', '2026-03-01')).toEqual({ from: '2026-02-28', to: '2026-02-28' }); // leap-safe
  });
});

describe('percentChange', () => {
  it('is relative to the previous period', () => {
    expect(percentChange(120, 100)).toBe(20);
    expect(percentChange(50, 100)).toBe(-50);
  });
  it('is undefined when there is nothing to compare with, not infinite', () => {
    expect(percentChange(5, 0)).toBeNull();
    expect(percentChange(0, 0)).toBeNull();
  });
});

describe('summarizeWater', () => {
  const rows = [
    { day: '2026-12-06', litres: 40 },
    { day: '2026-12-07', litres: 60 },
    { day: '2026-12-08', litres: 90 },
    { day: '2026-12-09', litres: 110 },
  ];
  it('totals the period and compares it with the previous one of the same length', () => {
    const s = summarizeWater(rows, '2026-12-08', '2026-12-09');
    expect(s).toMatchObject({ litres: 200, prevLitres: 100, changePct: 100, daysWithData: 2, days: 2 });
    expect(s.prevFrom).toBe('2026-12-06');
    expect(s.prevTo).toBe('2026-12-07');
  });
  it('says how many days had data, so a missing day is not silently read as zero use', () => {
    const s = summarizeWater([{ day: '2026-12-09', litres: 10 }], '2026-12-07', '2026-12-09');
    expect(s).toMatchObject({ days: 3, daysWithData: 1, litres: 10, prevLitres: 0, changePct: null });
  });
  it('ignores rows outside both periods', () => {
    const s = summarizeWater([{ day: '2026-11-01', litres: 999 }, ...rows], '2026-12-09', '2026-12-09');
    expect(s.litres).toBe(110);
    expect(s.prevLitres).toBe(90);
  });
});
