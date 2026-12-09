import { describe, expect, it } from 'vitest';
import {
  actionForExpiredCommand,
  actionsFromAck,
  actionsFromOfflineSweep,
  actionsFromPumpEvent,
  actionsFromReading,
} from '../src/alerts/rules.js';

const reading = (moisturePct: number) => ({ seq: 1, ts: 1, moisturePct, tempC: 25, humidityPct: 60, flowLpm: 0, tankEmpty: false });

describe('actionsFromPumpEvent', () => {
  it.each([
    ['tank-empty', 'tank-empty'],
    ['no-flow', 'no-flow'],
    ['max-run', 'pump-too-long'],
    ['sensor-invalid', 'sensor-invalid'],
  ])('a %s fault raises a %s alert for that device and zone', (reason, type) => {
    const a = actionsFromPumpEvent('node-1', 2, { kind: 'fault', reason });
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ op: 'raise', key: { type, deviceId: 'node-1', zoneId: 2 } });
  });
  it('ignores ordinary start, stop and manual events and unknown fault reasons', () => {
    expect(actionsFromPumpEvent('n', 1, { kind: 'start', reason: 'rule' })).toEqual([]);
    expect(actionsFromPumpEvent('n', 1, { kind: 'stop', reason: 'rule' })).toEqual([]);
    expect(actionsFromPumpEvent('n', 1, { kind: 'manual', reason: 'command' })).toEqual([]);
    expect(actionsFromPumpEvent('n', 1, { kind: 'fault', reason: 'something-new' })).toEqual([]);
  });
  it('a "fault-cleared" event resolves every fault alert of that zone (the node sends it once task 2.7 exists)', () => {
    const a = actionsFromPumpEvent('n', 1, { kind: 'manual', reason: 'fault-cleared' });
    expect(a.map((x) => x.op)).toEqual(['resolve', 'resolve', 'resolve', 'resolve']);
    expect(a.map((x) => x.key.type).sort()).toEqual(['no-flow', 'pump-too-long', 'sensor-invalid', 'tank-empty']);
  });
});

describe('actionsFromReading', () => {
  const cfg = { criticalMoisturePct: 15 };
  const types = (a: ReturnType<typeof actionsFromReading>) => a.map((x) => `${x.op}:${x.key.type}`);

  it('every reading says the device is back, so it resolves a device-offline alert', () => {
    expect(types(actionsFromReading('n', 1, reading(40), cfg))).toContain('resolve:device-offline');
    expect(actionsFromReading('n', 1, reading(40), cfg)[0]!.key.zoneId).toBeNull();
  });
  it('raises critical moisture at or below the threshold and clears it only after a margin', () => {
    expect(types(actionsFromReading('n', 1, reading(15), cfg))).toContain('raise:critical-moisture');
    expect(types(actionsFromReading('n', 1, reading(17), cfg))).not.toContain('resolve:critical-moisture'); // inside the band
    expect(types(actionsFromReading('n', 1, reading(17), cfg))).not.toContain('raise:critical-moisture');
    expect(types(actionsFromReading('n', 1, reading(20), cfg))).toContain('resolve:critical-moisture');
  });
});

describe('command and device rules', () => {
  it('an unacknowledged command raises an alert, and any answer from the node resolves it', () => {
    const c = { id: 9, deviceId: 'node-1', zoneId: 2, action: 'on' as const };
    expect(actionForExpiredCommand(c)).toMatchObject({ op: 'raise', key: { type: 'command-unacknowledged', deviceId: 'node-1', zoneId: 2 } });
    expect(actionsFromAck('node-1', 2, 'acknowledged')).toEqual([{ op: 'resolve', key: { type: 'command-unacknowledged', deviceId: 'node-1', zoneId: 2 } }]);
    expect(actionsFromAck('node-1', 2, 'rejected')).toHaveLength(1);
    expect(actionsFromAck('node-1', 2, 'expired')).toEqual([]);
  });
  it('the offline sweep raises for silent devices and resolves for the others it knows', () => {
    const a = actionsFromOfflineSweep(['b'], ['a', 'b', 'c']);
    expect(a.map((x) => `${x.op}:${x.key.deviceId}`)).toEqual(['resolve:a', 'raise:b', 'resolve:c']);
    expect(a.every((x) => x.key.type === 'device-offline' && x.key.zoneId === null)).toBe(true);
  });
});
