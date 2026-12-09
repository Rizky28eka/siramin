import { describe, expect, it } from 'vitest';
import { decideZone, dueSchedules, type ZoneInput, type ScheduleDef } from '../src/domain/auto-irrigation.js';

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 9, 4, 0, 0); // 11:00 local (UTC+7)
const rule = { onBelow: 30, offAbove: 45, maxRunS: 300, minRestS: 600 };
const base = (over: Partial<ZoneInput> = {}): ZoneInput => ({
  mode: 'auto',
  enabled: true,
  moisturePct: 20,
  readingAgeMs: 60_000,
  freshMaxAgeMs: 3 * MIN,
  sensorStuck: false,
  fault: false,
  pumpRunning: false,
  lastStopMs: undefined,
  pendingCommand: false,
  rule,
  now: NOW,
  ...over,
});

describe('decideZone: the server decides, with every unsafe state blocking a start', () => {
  it('starts a run when the soil is dry and everything is in order, for the configured maximum', () => {
    expect(decideZone(base())).toEqual({ action: 'start', durationS: 300, reason: 'kering' });
  });
  it('does nothing when moisture is in the band (hysteresis: a stopped pump stays stopped)', () => {
    expect(decideZone(base({ moisturePct: 38 }))).toMatchObject({ action: 'none' });
  });
  it('stops a running pump once moisture reaches the upper threshold, before the timer would', () => {
    expect(decideZone(base({ pumpRunning: true, moisturePct: 46 }))).toMatchObject({ action: 'stop' });
    expect(decideZone(base({ pumpRunning: true, moisturePct: 40 }))).toMatchObject({ action: 'none' }); // inside the band: keep running
  });
  it.each([
    ['zone not in automatic mode', base({ mode: 'manual' })],
    ['zone switched off for maintenance', base({ enabled: false })],
    ['no reading at all', base({ moisturePct: undefined })],
    ['stale reading (sensor or network silent)', base({ readingAgeMs: 10 * MIN })],
    ['stuck sensor', base({ sensorStuck: true })],
    ['latched fault on the node', base({ fault: true })],
    ['a command is still on its way', base({ pendingCommand: true })],
  ])('never starts when: %s', (_, input) => {
    expect(decideZone(input)).toMatchObject({ action: 'none' });
  });
  it('a stale reading never stops a run either: the node stops at expiry', () => {
    expect(decideZone(base({ pumpRunning: true, moisturePct: 50, readingAgeMs: 10 * MIN }))).toMatchObject({ action: 'none' });
  });
  it('rests after a stop before it starts again (minimum rest time)', () => {
    expect(decideZone(base({ lastStopMs: NOW - 2 * MIN }))).toMatchObject({ action: 'none', reason: 'istirahat' });
    expect(decideZone(base({ lastStopMs: NOW - 11 * MIN }))).toMatchObject({ action: 'start' });
  });
  it('never asks for longer than the configured run', () => {
    expect(decideZone(base({ rule: { ...rule, maxRunS: 90 } }))).toMatchObject({ action: 'start', durationS: 90 });
  });
});

describe('dueSchedules', () => {
  const sched = (over: Partial<ScheduleDef> = {}): ScheduleDef => ({
    id: 1,
    zoneId: 1,
    atLocal: '10:00',
    durationS: 120,
    onlyIfDry: true,
    enabled: true,
    ...over,
  });
  // 10:00 local = 03:00 UTC on 2026-12-09, offset +420
  const at = (hh: number, mm: number) => Date.UTC(2026, 11, 9, hh - 7, mm, 30);

  it('is due once per local day, at or after its time', () => {
    expect(dueSchedules([sched()], at(9, 59), 420, {})).toEqual([]);
    expect(dueSchedules([sched()], at(10, 0), 420, {}).map((d) => d.scheduleId)).toEqual([1]);
    expect(dueSchedules([sched()], at(10, 3), 420, { 1: '2026-12-09' })).toEqual([]); // already ran today
  });
  it('a disabled schedule is never due', () => {
    expect(dueSchedules([sched({ enabled: false })], at(10, 0), 420, {})).toEqual([]);
  });
  it('reports the day it ran, so tomorrow it is due again', () => {
    const d = dueSchedules([sched()], at(10, 0), 420, {});
    expect(d[0]).toMatchObject({ scheduleId: 1, zoneId: 1, durationS: 120, onlyIfDry: true, day: '2026-12-09' });
  });
});
