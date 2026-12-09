import { describe, expect, it } from 'vitest';
import { AlertService, type AlertStore } from '../src/alerts/service.js';
import { alertConfigFrom, loadConfig } from '../src/config.js';
import type { Alert } from '../src/domain/alerts.js';

const HOUR = 3_600_000;
const D0 = Date.UTC(2026, 11, 9, 10, 0, 0); // 10:00 UTC, outside quiet hours
const cfg = { repeatIntervalMs: 30 * 60_000, utcOffsetMin: 0, quietHours: { startHour: 22, endHour: 6 }, summaryHour: null };
const tank = { type: 'tank-empty' as const, deviceId: 'node-1', zoneId: 1 };

function rig(opts: { failStore?: boolean; failNotify?: boolean; noNotifier?: boolean; restored?: Alert[] } = {}) {
  const saved: Alert[] = [];
  const sent: string[] = [];
  const errors: unknown[] = [];
  let clock = D0;
  const store: AlertStore = {
    async save(a) {
      if (opts.failStore) throw new Error('db down');
      saved.push({ ...a });
    },
    async loadActive() {
      return { active: opts.restored ?? [], nextId: 1 };
    },
  };
  const svc = new AlertService({
    config: cfg,
    store,
    notifier: opts.noNotifier ? null : { notify: async (t) => { if (opts.failNotify) throw new Error('telegram down'); sent.push(t); return 1; } },
    now: () => clock,
    onError: (e) => errors.push(e),
  });
  return { svc, saved, sent, errors, advance: (ms: number) => (clock += ms) };
}

describe('AlertService', () => {
  it('stores each change and sends the notification', async () => {
    const r = rig();
    await r.svc.apply([{ op: 'raise', key: tank, message: 'Tangki kosong' }]);
    await r.svc.flush();
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toContain('KRITIS');
    expect(r.saved.at(-1)).toMatchObject({ status: 'raised', notifiedCount: 1 });
    await r.svc.apply([{ op: 'resolve', key: tank }]);
    await r.svc.flush();
    expect(r.sent[1]).toContain('SELESAI');
    expect(r.saved.at(-1)).toMatchObject({ status: 'resolved' });
  });

  it('keeps working when the store or the notifier fails, and reports the error', async () => {
    const a = rig({ failStore: true });
    await a.svc.apply([{ op: 'raise', key: tank, message: 'x' }]);
    await a.svc.flush();
    expect(a.errors.length).toBeGreaterThan(0);
    expect(a.svc.active()).toHaveLength(1); // still tracked in memory
    expect(a.sent).toHaveLength(1);

    const b = rig({ failNotify: true });
    await b.svc.apply([{ op: 'raise', key: tank, message: 'x' }]);
    await b.svc.flush();
    expect(b.errors.length).toBeGreaterThan(0);
    expect(b.saved.length).toBeGreaterThan(0);
  });

  it('works without a notifier (Telegram off)', async () => {
    const r = rig({ noNotifier: true });
    await r.svc.apply([{ op: 'raise', key: tank, message: 'x' }]);
    await r.svc.flush();
    expect(r.saved).not.toHaveLength(0);
    expect(r.sent).toEqual([]);
  });

  it('repeats on tick after the interval and restores active alerts on init', async () => {
    const first = rig();
    await first.svc.apply([{ op: 'raise', key: tank, message: 'Tangki kosong' }]);
    await first.svc.flush();
    const persisted = first.saved.at(-1)!;
    const second = rig({ restored: [persisted] });
    await second.svc.init();
    expect(second.svc.active()).toHaveLength(1);
    second.advance(31 * 60_000);
    await second.svc.tick();
    expect(second.sent).toHaveLength(1);
    expect(second.sent[0]).toContain('ulang');
  });

  it('acknowledge stops repeats', async () => {
    const r = rig();
    await r.svc.apply([{ op: 'raise', key: tank, message: 'x' }]);
    const id = r.svc.active()[0]!.id;
    expect(r.svc.acknowledge(id, 'operator:ani')?.status).toBe('acknowledged');
    r.advance(2 * HOUR);
    await r.svc.tick();
    expect(r.sent).toHaveLength(1);
  });
});

describe('alert configuration', () => {
  it('defaults to no quiet hours and a 30 minute repeat', () => {
    const a = alertConfigFrom(loadConfig({}));
    expect(a).toMatchObject({ repeatIntervalMs: 30 * 60_000, utcOffsetMin: 0, quietHours: undefined, summaryHour: null });
  });
  it('reads quiet hours, offset and summary hour, and needs both ends of the quiet window', () => {
    const a = alertConfigFrom(loadConfig({ QUIET_START_HOUR: '22', QUIET_END_HOUR: '6', UTC_OFFSET_MIN: '420', SUMMARY_HOUR: '7', ALERT_REPEAT_MIN: '10' }));
    expect(a).toMatchObject({ repeatIntervalMs: 600_000, utcOffsetMin: 420, quietHours: { startHour: 22, endHour: 6 }, summaryHour: 7 });
    expect(() => loadConfig({ QUIET_START_HOUR: '22' })).toThrow(/QUIET/);
    expect(() => loadConfig({ QUIET_START_HOUR: '25', QUIET_END_HOUR: '6' })).toThrow();
  });
});
