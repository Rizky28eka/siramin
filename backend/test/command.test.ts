import { describe, expect, it } from 'vitest';
import { ackSchema, buildCommandMessage, eventSchema, pumpCommandSchema } from '../src/domain/command.js';
import { CommandTracker } from '../src/domain/command-tracker.js';

describe('pumpCommandSchema', () => {
  it('accepts on with a duration and off without one', () => {
    expect(pumpCommandSchema.safeParse({ id: 1, action: 'on', durationS: 60 }).success).toBe(true);
    expect(pumpCommandSchema.safeParse({ id: 2, action: 'off' }).success).toBe(true);
  });
  it.each([
    { id: 1, action: 'on' },
    { id: 1, action: 'on', durationS: 0 },
    { id: 1, action: 'on', durationS: 1.5 },
    { id: 1, action: 'on', durationS: 86401 },
    { id: 1, action: 'off', durationS: 60 },
    { id: -1, action: 'off' },
    { id: 1, action: 'toggle' },
  ])('rejects %j', (c) => expect(pumpCommandSchema.safeParse(c).success).toBe(false));
});

describe('clear-fault command', () => {
  it('is accepted without a duration and refused with one', () => {
    expect(pumpCommandSchema.safeParse({ id: 5, action: 'clear-fault' }).success).toBe(true);
    expect(pumpCommandSchema.safeParse({ id: 5, action: 'clear-fault', durationS: 10 }).success).toBe(false);
  });
  it('is published on the same topic with the payload the firmware parses', () => {
    const m = buildCommandMessage({ id: 5, deviceId: 'node-1', zoneId: 2, action: 'clear-fault' });
    expect(m.topic).toBe('siramin/node-1/cmd/zone/2/pump');
    expect(JSON.parse(m.payload)).toEqual({ id: 5, action: 'clear-fault' });
  });
  it('the tracker refuses a duration on it, and it neither replaces nor is replaced by on/off commands', () => {
    const t = new CommandTracker(opts);
    expect(t.create({ deviceId: 'node-1', zoneId: 1, action: 'clear-fault', durationS: 5 }, 0)).toMatchObject({ ok: false });
    const off = created(t, { deviceId: 'node-1', zoneId: 1, action: 'off' } as never);
    const clear = created(t, { deviceId: 'node-1', zoneId: 1, action: 'clear-fault' } as never);
    expect(t.get(off.id)?.state).toBe('requested');     // an unacknowledged "off" keeps being retried
    created(t, on);                                       // a new "on" replaces the "off", not the clear
    expect(t.get(off.id)?.state).toBe('superseded');
    expect(t.get(clear.id)?.state).toBe('requested');
    const clear2 = created(t, { deviceId: 'node-1', zoneId: 1, action: 'clear-fault' } as never);
    expect(t.get(clear.id)?.state).toBe('superseded');  // two pending clears: only the newest
    expect(t.get(clear2.id)?.state).toBe('requested');
  });
});

describe('ack and event schemas', () => {
  it('parses what the firmware sends', () => {
    expect(ackSchema.parse({ id: 12, status: 'rejected', reason: 'tank-empty' })).toEqual({ id: 12, status: 'rejected', reason: 'tank-empty' });
    expect(ackSchema.parse({ id: 3, status: 'accepted' }).status).toBe('accepted');
    expect(eventSchema.parse({ ts: 1700000000, kind: 'fault', reason: 'no-flow' }).kind).toBe('fault');
    expect(eventSchema.parse({ kind: 'start', reason: 'rule' }).ts).toBeUndefined();
  });
  it('rejects unknown status and kind', () => {
    expect(ackSchema.safeParse({ id: 1, status: 'maybe' }).success).toBe(false);
    expect(eventSchema.safeParse({ kind: 'explode', reason: 'x' }).success).toBe(false);
  });
});

describe('buildCommandMessage', () => {
  it('uses the topic the firmware subscribes to and the payload it parses', () => {
    const m = buildCommandMessage({ id: 12, deviceId: 'node-1', zoneId: 2, action: 'on', durationS: 120 });
    expect(m.topic).toBe('siramin/node-1/cmd/zone/2/pump');
    expect(JSON.parse(m.payload)).toEqual({ id: 12, action: 'on', durationS: 120 });
    const off = buildCommandMessage({ id: 13, deviceId: 'node-1', zoneId: 2, action: 'off' });
    expect(JSON.parse(off.payload)).toEqual({ id: 13, action: 'off' });
  });
});

const opts = { ackTimeoutMs: 10_000, maxAttempts: 3, maxDurationS: 300, firstId: 1000 };
const on = { deviceId: 'node-1', zoneId: 1, action: 'on' as const, durationS: 120 };

function created(t: CommandTracker, input = on, now = 0) {
  const r = t.create(input, now);
  if (!r.ok) throw new Error(r.error);
  return r.command;
}

describe('CommandTracker lifecycle', () => {
  it('goes requested -> delivered -> acknowledged', () => {
    const t = new CommandTracker(opts);
    const c = created(t);
    expect(c.state).toBe('requested');
    t.markDelivered(c.id, 100);
    expect(t.get(c.id)?.state).toBe('delivered');
    const done = t.onAck('node-1', 1, { id: c.id, status: 'accepted' });
    expect(done?.state).toBe('acknowledged');
    expect(t.tick(999_999)).toEqual({ retry: [], expired: [] });
  });

  it('a rejected ack is final and carries the reason', () => {
    const t = new CommandTracker(opts);
    const c = created(t);
    t.markDelivered(c.id, 0);
    const r = t.onAck('node-1', 1, { id: c.id, status: 'rejected', reason: 'tank-empty' });
    expect(r?.state).toBe('rejected');
    expect(r?.reason).toBe('tank-empty');
    expect(t.tick(60_000).retry).toEqual([]);
  });

  it('accepts an ack that arrives before the delivery was recorded', () => {
    const t = new CommandTracker(opts);
    const c = created(t);
    expect(t.onAck('node-1', 1, { id: c.id, status: 'accepted' })?.state).toBe('acknowledged');
  });

  it('ignores acks for unknown ids, other devices or other zones, and repeated acks', () => {
    const t = new CommandTracker(opts);
    const c = created(t);
    t.markDelivered(c.id, 0);
    expect(t.onAck('node-1', 1, { id: 99999, status: 'accepted' })).toBeNull();
    expect(t.onAck('node-2', 1, { id: c.id, status: 'accepted' })).toBeNull();
    expect(t.onAck('node-1', 2, { id: c.id, status: 'accepted' })).toBeNull();
    expect(t.get(c.id)?.state).toBe('delivered');
    expect(t.onAck('node-1', 1, { id: c.id, status: 'accepted' })?.state).toBe('acknowledged');
    expect(t.onAck('node-1', 1, { id: c.id, status: 'rejected', reason: 'x' })).toBeNull();
    expect(t.get(c.id)?.state).toBe('acknowledged');
  });
});

describe('CommandTracker retry and expiry', () => {
  it('retries a bounded number of times, then expires and reports it once', () => {
    const t = new CommandTracker(opts);
    const c = created(t);
    t.markDelivered(c.id, 0);                       // attempt 1
    expect(t.tick(9_999)).toEqual({ retry: [], expired: [] });
    let r = t.tick(10_000);
    expect(r.retry.map((x) => x.id)).toEqual([c.id]);
    expect(t.get(c.id)?.state).toBe('requested');
    t.markDelivered(c.id, 10_000);                  // attempt 2
    r = t.tick(20_000);
    expect(r.retry).toHaveLength(1);
    t.markDelivered(c.id, 20_000);                  // attempt 3
    r = t.tick(30_000);
    expect(r.retry).toEqual([]);
    expect(r.expired.map((x) => x.id)).toEqual([c.id]);
    expect(t.get(c.id)?.state).toBe('expired');
    expect(t.get(c.id)?.attempts).toBe(3);
    expect(t.tick(60_000)).toEqual({ retry: [], expired: [] }); // alert is not repeated
  });

  it('a late accepted ack after expiry is recorded as acknowledged (the pump may be running)', () => {
    const t = new CommandTracker({ ...opts, maxAttempts: 1 });
    const c = created(t);
    t.markDelivered(c.id, 0);
    t.tick(10_000);
    expect(t.get(c.id)?.state).toBe('expired');
    const late = t.onAck('node-1', 1, { id: c.id, status: 'accepted' });
    expect(late?.state).toBe('acknowledged');
    expect(late?.late).toBe(true);
  });
});

describe('CommandTracker maximum age', () => {
  it('expires a command that was never delivered within ackTimeout x maxAttempts', () => {
    const t = new CommandTracker(opts);
    const c = created(t);
    expect(t.tick(29_999)).toEqual({ retry: [], expired: [] });
    const r = t.tick(30_000);
    expect(r.expired.map((x) => x.id)).toEqual([c.id]);
    expect(t.get(c.id)?.state).toBe('expired');
  });
  it('lists commands by state', () => {
    const t = new CommandTracker(opts);
    const c = created(t);
    expect(t.list('requested').map((x) => x.id)).toEqual([c.id]);
    t.markDelivered(c.id, 0);
    expect(t.list('requested')).toEqual([]);
  });
});

describe('CommandTracker safety rules', () => {
  it('a newer command for the same zone supersedes an older one so it is never retried', () => {
    const t = new CommandTracker(opts);
    const a = created(t);
    t.markDelivered(a.id, 0);
    const off = created(t, { deviceId: 'node-1', zoneId: 1, action: 'off' as const } as never, 1000);
    expect(t.get(a.id)?.state).toBe('superseded');
    expect(t.tick(5_000).retry).toEqual([]);           // the old "on" is never retried
    t.markDelivered(off.id, 1000);
    expect(t.tick(11_000).retry.map((x) => x.id)).toEqual([off.id]);
    // an ack for the superseded command changes nothing
    expect(t.onAck('node-1', 1, { id: a.id, status: 'accepted' })).toBeNull();
  });

  it('does not supersede commands for another zone or device', () => {
    const t = new CommandTracker(opts);
    const a = created(t);
    created(t, { ...on, zoneId: 2 });
    created(t, { ...on, deviceId: 'node-2' });
    expect(t.get(a.id)?.state).toBe('requested');
  });

  it('refuses a duration above the configured cap, or none for "on"', () => {
    const t = new CommandTracker(opts);
    expect(t.create({ ...on, durationS: 301 }, 0)).toMatchObject({ ok: false });
    expect(t.create({ ...on, durationS: 0 }, 0)).toMatchObject({ ok: false });
    expect(t.create({ ...on, durationS: undefined }, 0)).toMatchObject({ ok: false });
    expect(t.create({ ...on, durationS: 300 }, 0)).toMatchObject({ ok: true });
  });

  it('issues strictly increasing ids starting from the seed', () => {
    const t = new CommandTracker(opts);
    const ids = [created(t).id, created(t).id, created(t).id];
    expect(ids).toEqual([1000, 1001, 1002]);
  });
});
