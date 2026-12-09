import { describe, expect, it } from 'vitest';
import { decide, validateRule } from '../src/domain/irrigation.js';

const rule = { onBelow: 30, offAbove: 45, maxRunSeconds: 600 };

describe('decide', () => {
  it('starts when dry and stopped', () => expect(decide(rule, 25, false)).toBe('start'));
  it('holds inside the band either way', () => {
    expect(decide(rule, 40, false)).toBe('hold');
    expect(decide(rule, 40, true)).toBe('hold');
  });
  it('stops when wet and running', () => expect(decide(rule, 46, true)).toBe('stop'));
});

describe('validateRule', () => {
  it('accepts a sane rule', () => expect(validateRule(rule)).toBeNull());
  it('rejects inverted thresholds', () => {
    expect(validateRule({ ...rule, onBelow: 50 })).not.toBeNull();
  });
  it('rejects a zero max run', () => {
    expect(validateRule({ ...rule, maxRunSeconds: 0 })).not.toBeNull();
  });
});
