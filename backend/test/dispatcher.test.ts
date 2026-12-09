import { describe, expect, it } from 'vitest';
import { CommandTracker } from '../src/domain/command-tracker.js';
import { CommandDispatcher, type AuditSink, type WaterGuard } from '../src/commands/dispatcher.js';
import { parseNodeTopic } from '../src/ingest/topic.js';
import { routeMessage, type PumpLog } from '../src/ingest/router.js';
import type { ReadingStore } from '../src/ingest/store.js';

const opts = { ackTimeoutMs: 10_000, maxAttempts: 3, maxDurationS: 300, firstId: 500 };

function rig(guard?: WaterGuard) {
  const published: { topic: string; payload: string }[] = [];
  const audit: { actor: string; action: string; detail: unknown }[] = [];
  const alerts: number[] = [];
  let failPublish = false;
  let clock = 0;
  const auditSink: AuditSink = { async add(actor, action, detail) { audit.push({ actor, action, detail }); } };
  const tracker = new CommandTracker(opts);
  const dispatcher = new CommandDispatcher({
    tracker,
    publish: async (topic, payload) => {
      if (failPublish) throw new Error('broker down');
      published.push({ topic, payload });
    },
    audit: auditSink,
    now: () => clock,
    onAlert: (c) => alerts.push(c.id),
    ...(guard ? { waterGuard: guard } : {}),
  });
  return { dispatcher, tracker, published, audit, alerts, setClock: (t: number) => (clock = t), failPublish: (v: boolean) => (failPublish = v) };
}
const on = { deviceId: 'node-1', zoneId: 1, action: 'on' as const, durationS: 120 };

describe('parseNodeTopic', () => {
  it.each([
    ['siramin/n1/zone/3/reading', { deviceId: 'n1', zoneId: 3, kind: 'reading' }],
    ['siramin/n1/zone/3/ack', { deviceId: 'n1', zoneId: 3, kind: 'ack' }],
    ['siramin/n1/zone/3/event', { deviceId: 'n1', zoneId: 3, kind: 'event' }],
  ])('parses %s', (t, want) => expect(parseNodeTopic(t)).toEqual(want));
  it.each(['siramin/n1/zone/3/cmd', 'siramin/n1/cmd/zone/3/pump', 'x/n1/zone/3/ack', 'siramin/n1/zone/a/ack'])('rejects %s', (t) =>
    expect(parseNodeTopic(t)).toBeNull());
});

describe('CommandDispatcher', () => {
  it('publishes the command, marks it delivered and audits who asked', async () => {
    const r = rig();
    const res = await r.dispatcher.request(on, 'operator:ani');
    expect(res.ok).toBe(true);
    expect(r.published).toHaveLength(1);
    expect(r.published[0]!.topic).toBe('siramin/node-1/cmd/zone/1/pump');
    expect(JSON.parse(r.published[0]!.payload)).toEqual({ id: 500, action: 'on', durationS: 120 });
    expect(r.tracker.get(500)?.state).toBe('delivered');
    expect(r.audit[0]).toMatchObject({ actor: 'operator:ani', action: 'pump.command.request' });
  });

  it('records the ack and audits the verdict', async () => {
    const r = rig();
    await r.dispatcher.request(on, 'operator:ani');
    await r.dispatcher.handleAck('node-1', 1, { id: 500, status: 'rejected', reason: 'tank-empty' });
    expect(r.tracker.get(500)?.state).toBe('rejected');
    expect(r.audit.at(-1)).toMatchObject({ actor: 'node-1', action: 'pump.command.rejected' });
  });

  it('retries after the ack timeout, then alerts once when attempts run out', async () => {
    const r = rig();
    await r.dispatcher.request(on, 'owner');
    for (let t = 10_000; t <= 40_000; t += 10_000) {
      r.setClock(t);
      await r.dispatcher.tick();
    }
    expect(r.published).toHaveLength(3); // initial + 2 retries = maxAttempts
    expect(r.tracker.get(500)?.state).toBe('expired');
    expect(r.alerts).toEqual([500]);
    expect(r.audit.some((a) => a.action === 'pump.command.expired')).toBe(true);
  });

  it('keeps a command that could not be published and retries it on the next tick', async () => {
    const r = rig();
    r.failPublish(true);
    const res = await r.dispatcher.request(on, 'owner');
    expect(res.ok).toBe(true); // accepted for delivery, not lost
    expect(r.tracker.get(500)?.state).toBe('requested');
    r.failPublish(false);
    r.setClock(1000);
    await r.dispatcher.tick();
    expect(r.tracker.get(500)?.state).toBe('delivered');
  });

  it('never publishes a stale command after a long broker outage', async () => {
    const r = rig();
    r.failPublish(true);
    await r.dispatcher.request(on, 'owner');
    r.failPublish(false);
    r.setClock(3_600_000); // an hour later
    await r.dispatcher.tick();
    expect(r.published).toHaveLength(0);
    expect(r.tracker.get(500)?.state).toBe('expired');
    expect(r.alerts).toEqual([500]);
  });

  it('refuses "on" when the daily water cap is reached, but never blocks "off"', async () => {
    const r = rig(async () => ({ usedL: 120, capL: 100, enabled: true }));
    const res = await r.dispatcher.request(on, 'owner');
    expect(res).toMatchObject({ ok: false });
    expect(r.published).toHaveLength(0);
    expect(r.audit.at(-1)).toMatchObject({ action: 'pump.command.refused' });
    const off = await r.dispatcher.request({ deviceId: 'node-1', zoneId: 1, action: 'off' }, 'owner');
    expect(off.ok).toBe(true);
  });

  it('allows "on" when there is no cap or the cap is not reached', async () => {
    expect((await rig(async () => ({ usedL: 10, capL: null, enabled: true })).dispatcher.request(on, 'o')).ok).toBe(true);
    expect((await rig(async () => ({ usedL: 99, capL: 100, enabled: true })).dispatcher.request(on, 'o')).ok).toBe(true);
  });

  it('refuses "on" if the water guard itself fails (fail closed)', async () => {
    const r = rig(async () => { throw new Error('db down'); });
    expect(await r.dispatcher.request(on, 'owner')).toMatchObject({ ok: false });
    expect(r.published).toHaveLength(0);
  });
});

describe('clearing a fault through the dispatcher', () => {
  it('publishes the command, audits who asked, and is never blocked by the water cap', async () => {
    const r = rig(async () => ({ usedL: 999, capL: 1, enabled: true }));
    const res = await r.dispatcher.request({ deviceId: 'node-1', zoneId: 1, action: 'clear-fault' }, 'owner:budi');
    expect(res.ok).toBe(true);
    expect(JSON.parse(r.published[0]!.payload)).toEqual({ id: 500, action: 'clear-fault' });
    expect(r.audit[0]).toMatchObject({ actor: 'owner:budi', action: 'pump.command.request', detail: { action: 'clear-fault' } });
  });
});

describe('zone maintenance state', () => {
  it('refuses "on" for a zone that is switched off for maintenance, but allows "off"', async () => {
    const r = rig(async () => ({ usedL: 0, capL: null, enabled: false }));
    const res = await r.dispatcher.request(on, 'owner');
    expect(res).toMatchObject({ ok: false });
    expect(res.ok ? '' : res.error).toContain('maintenance');
    expect(r.published).toHaveLength(0);
    expect(r.audit.at(-1)).toMatchObject({ action: 'pump.command.refused' });
    expect((await r.dispatcher.request({ deviceId: 'node-1', zoneId: 1, action: 'off' }, 'owner')).ok).toBe(true);
  });
  it('a zone that is enabled behaves as before', async () => {
    expect((await rig(async () => ({ usedL: 0, capL: null, enabled: true })).dispatcher.request(on, 'owner')).ok).toBe(true);
  });
});

describe('routeMessage', () => {
  function deps() {
    const events: unknown[] = [];
    const pumpLog: PumpLog = { async addPumpEvent(zoneId, ts, kind, reason) { events.push({ zoneId, ts, kind, reason }); } };
    const readings: ReadingStore = { async save() { return true; } };
    const r = rig();
    return { events, r, d: { readings, pumpLog, dispatcher: r.dispatcher, now: () => 1_700_000_000_000 } };
  }

  it('stores a node pump event, defaulting the time to now', async () => {
    const { events, d } = deps();
    expect(await routeMessage('siramin/node-1/zone/1/event', JSON.stringify({ kind: 'start', reason: 'rule' }), d)).toBe('event-stored');
    expect(await routeMessage('siramin/node-1/zone/1/event', JSON.stringify({ ts: 1700000100, kind: 'fault', reason: 'no-flow' }), d)).toBe('event-stored');
    expect(events).toEqual([
      { zoneId: 1, ts: 1_700_000_000, kind: 'start', reason: 'rule' },
      { zoneId: 1, ts: 1_700_000_100, kind: 'fault', reason: 'no-flow' },
    ]);
  });

  it('applies an ack to the tracker and ignores one that matches nothing', async () => {
    const { r, d } = deps();
    await r.dispatcher.request(on, 'owner');
    expect(await routeMessage('siramin/node-1/zone/1/ack', JSON.stringify({ id: 500, status: 'accepted' }), d)).toBe('ack-applied');
    expect(await routeMessage('siramin/node-1/zone/1/ack', JSON.stringify({ id: 500, status: 'accepted' }), d)).toBe('ack-ignored');
    expect(await routeMessage('siramin/node-9/zone/1/ack', JSON.stringify({ id: 501, status: 'accepted' }), d)).toBe('ack-ignored');
  });

  it('rejects malformed node messages without side effects', async () => {
    const { events, d } = deps();
    expect(await routeMessage('siramin/node-1/zone/1/event', '{nope', d)).toBe('bad-json');
    expect(await routeMessage('siramin/node-1/zone/1/event', JSON.stringify({ kind: 'explode', reason: 'x' }), d)).toBe('invalid');
    expect(await routeMessage('siramin/node-1/zone/1/ack', JSON.stringify({ id: 'x' }), d)).toBe('invalid');
    expect(await routeMessage('siramin/node-1/other', '{}', d)).toBe('bad-topic');
    expect(events).toHaveLength(0);
  });

  it('still routes readings to the reading store', async () => {
    const { d } = deps();
    const good = { seq: 1, ts: 1_700_000_000, moisturePct: 40, tempC: 25, humidityPct: 60, flowLpm: 0, tankEmpty: false };
    expect(await routeMessage('siramin/node-1/zone/1/reading', JSON.stringify(good), d)).toBe('stored');
  });
});
