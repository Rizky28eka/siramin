import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApiApp, type ApiDeps } from '../src/api/app.js';
import { alertsPort, auditPort, commandPort, zonesPort } from '../src/api/adapters.js';
import { FailureLimiter } from '../src/api/limiter.js';
import { TokenStore } from '../src/api/token-store.js';
import { CommandDispatcher } from '../src/commands/dispatcher.js';
import { CommandTracker } from '../src/domain/command-tracker.js';
import { AlertService } from '../src/alerts/service.js';
import { PgAlertStore } from '../src/alerts/pg-store.js';
import type { FastifyInstance } from 'fastify';

const adminUrl = process.env.TEST_ADMIN_URL ?? 'postgres://localhost:5432/postgres';
const dbName = `siramin_api_${process.pid}`;
let pgUp: boolean;
try {
  const c = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 1500 });
  await c.connect();
  await c.end();
  pgUp = true;
} catch {
  pgUp = false;
}

describe.skipIf(!pgUp)('operator API: authentication, roles, tokens, audit, brute-force limit', () => {
  let pool: pg.Pool;
  let app: FastifyInstance;
  let tokens: TokenStore;
  let published: Array<{ topic: string; payload: string }>;
  let owner: string;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const u = new URL(adminUrl);
    u.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: u.toString() });
    const ddl = readFileSync(new URL('../../infra/timescale/001_schema.sql', import.meta.url), 'utf8')
      .split('\n').filter((l) => !/timescaledb|create_hypertable/i.test(l)).join('\n');
    await pool.query(ddl);
    await pool.query("INSERT INTO device (id, name) VALUES ('node-1', 'N1')");
    await pool.query("INSERT INTO zone (id, device_id, name, mode) VALUES (1, 'node-1', 'Kebun A', 'manual')");

    published = [];
    const tracker = new CommandTracker({ ackTimeoutMs: 600_000, maxAttempts: 3, maxDurationS: 3600, firstId: 1 });
    const dispatcher = new CommandDispatcher({
      tracker, publish: async (t, p) => { published.push({ topic: t, payload: p }); },
      audit: auditPort(pool), now: () => Date.now(), onAlert: () => undefined,
    });
    tokens = new TokenStore(pool);
    const alerts = new AlertService({
      config: { repeatIntervalMs: 60_000, utcOffsetMin: 0, summaryHour: null },
      store: new PgAlertStore(pool), notifier: null, now: () => Date.now(), onError: () => undefined,
    });
    await alerts.init();
    const deps: ApiDeps = {
      tokens,
      limiter: new FailureLimiter({ maxFailures: 5, windowMs: 60_000, lockMs: 15 * 60_000, now: () => Date.now() }),
      maxManualS: 300,
      audit: auditPort(pool),
      zones: zonesPort(pool),
      alerts: alertsPort(alerts),
      command: commandPort(pool, dispatcher),
    };
    app = buildApiApp(deps);
    // the first owner token is created directly, as the installer does once
    const first = await tokens.create({ name: 'pemilik', role: 'owner', days: 30, by: 'installer' });
    owner = first.token;
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const call = (method: string, url: string, token?: string, body?: unknown, ip = '10.0.0.1') =>
    app.inject({
      method: method as 'GET', url, remoteAddress: ip,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });

  const mint = async (role: 'owner' | 'operator' | 'admin', name: string) => {
    const r = await call('POST', '/api/tokens', owner, { name, role, days: 30 });
    expect(r.statusCode).toBe(201);
    return r.json().token as string;
  };

  it('rejects a request with no token, a malformed one, or an unknown one, with the same answer', async () => {
    const none = await call('GET', '/api/zones', undefined, undefined, '10.1.0.1');
    const bad = await call('GET', '/api/zones', 'sir_999.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', undefined, '10.1.0.2');
    const junk = await call('GET', '/api/zones', 'nonsense', undefined, '10.1.0.3');
    expect([none.statusCode, bad.statusCode, junk.statusCode]).toEqual([401, 401, 401]);
    expect(none.json()).toEqual({ error: 'unauthorized' });
    expect(bad.json()).toEqual(none.json());
  });

  it('a valid operator token reads zones and runs the pump within the manual cap, through the guarded path', async () => {
    const op = await mint('operator', 'ani');
    expect((await call('GET', '/api/zones', op)).statusCode).toBe(200);
    const ok = await call('POST', '/api/zones/1/pump', op, { action: 'on', minutes: 3 });
    expect(ok.statusCode).toBe(200);
    const sent = published.find((m) => m.topic.endsWith('/zone/1/pump') && JSON.parse(m.payload).action === 'on');
    expect(JSON.parse(sent!.payload)).toMatchObject({ action: 'on', durationS: 180 });
    const tooLong = await call('POST', '/api/zones/1/pump', op, { action: 'on', minutes: 6 });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json().error).toMatch(/maximum is 5/);
    const audit = await pool.query("SELECT actor FROM audit_log WHERE action = 'pump.command.request' AND actor = 'api:ani'");
    expect(audit.rows.length).toBeGreaterThan(0);
  });

  it('an operator cannot change rules, manage tokens, or read the audit log', async () => {
    const op = await mint('operator', 'budi');
    expect((await call('PATCH', '/api/zones/1', op, { mode: 'auto' })).statusCode).toBe(403);
    expect((await call('GET', '/api/tokens', op)).statusCode).toBe(403);
    expect((await call('POST', '/api/tokens', op, { name: 'x', role: 'owner' })).statusCode).toBe(403);
    expect((await call('GET', '/api/audit', op)).statusCode).toBe(403);
    const forbidden = await pool.query("SELECT count(*) AS n FROM audit_log WHERE action = 'auth.forbidden' AND actor = 'api:budi'");
    expect(Number(forbidden.rows[0].n)).toBeGreaterThanOrEqual(4);
  });

  it('an admin reads the audit log but cannot run the pump', async () => {
    const adm = await mint('admin', 'sri');
    expect((await call('GET', '/api/audit?limit=5', adm)).statusCode).toBe(200);
    expect((await call('POST', '/api/zones/1/pump', adm, { action: 'on', minutes: 1 })).statusCode).toBe(403);
  });

  it('the owner changes a zone to automatic and the change is audited with before and after', async () => {
    const r = await call('PATCH', '/api/zones/1', owner, { mode: 'auto', onBelow: 28 });
    expect(r.statusCode).toBe(200);
    const z = await pool.query("SELECT mode, on_below FROM zone WHERE id = 1");
    expect(z.rows[0]).toEqual({ mode: 'auto', on_below: 28 });
    const a = await pool.query("SELECT detail FROM audit_log WHERE action = 'zone.config' ORDER BY id DESC LIMIT 1");
    expect(a.rows[0].detail).toMatchObject({ zoneId: 1, from: { mode: 'manual' }, to: { mode: 'auto', onBelow: 28 } });
  });

  it('rejects a threshold pair that does not make sense, and unknown fields', async () => {
    expect((await call('PATCH', '/api/zones/1', owner, { onBelow: 50 })).statusCode).toBe(400);   // 50 >= 45 (offAbove)
    expect((await call('PATCH', '/api/zones/1', owner, { role: 'owner' })).statusCode).toBe(400);
    expect((await call('PATCH', '/api/zones/1', owner, {})).statusCode).toBe(400);
  });

  it('the owner creates, rotates and revokes tokens; the plain token is shown only at creation', async () => {
    const created = await call('POST', '/api/tokens', owner, { name: 'tamu', role: 'operator', days: 7 });
    const plain = created.json().token as string;
    expect(plain).toMatch(/^sir_\d+\./);
    const list = await call('GET', '/api/tokens', owner);
    expect(JSON.stringify(list.json())).not.toContain(plain.split('.')[1]!);
    expect(JSON.stringify(list.json())).not.toMatch(/tokenHash|token_hash/);
    const id = created.json().id as number;

    const rot = await call('POST', `/api/tokens/${id}/rotate`, owner);
    expect(rot.statusCode).toBe(201);
    const fresh = rot.json().token as string;
    expect((await call('GET', '/api/zones', plain)).statusCode).toBe(401);    // old one dead at once
    expect((await call('GET', '/api/zones', fresh)).statusCode).toBe(200);   // new one works

    expect((await call('DELETE', `/api/tokens/${rot.json().id}`, owner)).statusCode).toBe(200);
    expect((await call('GET', '/api/zones', fresh)).statusCode).toBe(401);   // revoked
  });

  it('an expired token is refused', async () => {
    const t = await tokens.create({ name: 'lama', role: 'operator', days: 1, by: 'test' });
    await pool.query("UPDATE api_token SET expires_at = now() - interval '1 minute' WHERE id = $1", [t.id]);
    expect((await call('GET', '/api/zones', t.token)).statusCode).toBe(401);
  });

  it('tokens never appear in the audit log or in any response except the one that creates them', async () => {
    const logs = await pool.query("SELECT detail::text AS d, actor FROM audit_log");
    const text = logs.rows.map((r) => `${r.actor} ${r.d}`).join('\n');
    expect(text).not.toContain(owner.split('.')[1]!);
    expect(text).not.toMatch(/sir_\d+\.[A-Za-z0-9_-]{20,}/);
  });

  it('after repeated failures from one address, that address is locked out and others are not', async () => {
    for (let i = 0; i < 5; i++) await call('GET', '/api/zones', 'sir_1.wrongwrongwrongwrongwrongwrongwrongwrong', undefined, '10.9.9.9');
    expect((await call('GET', '/api/zones', owner, undefined, '10.9.9.9')).statusCode).toBe(429);
    expect((await call('GET', '/api/zones', owner, undefined, '10.8.8.8')).statusCode).toBe(200);
  });

  it('an operator acknowledges an open alert through the API, and the acknowledgement is audited', async () => {
    await pool.query("INSERT INTO alert (id, type, device_id, zone_id, severity, status, message, raised_at, notified_count) VALUES (900, 'no-flow', 'node-1', 1, 'critical', 'raised', 'uji', now(), 0) ON CONFLICT (id) DO NOTHING");
    // the engine must know about it: restore it through a fresh service as the server does on start
    const alerts = new AlertService({ config: { repeatIntervalMs: 60_000, utcOffsetMin: 0, summaryHour: null }, store: new PgAlertStore(pool), notifier: null, now: () => Date.now(), onError: () => undefined });
    await alerts.init();
    const deps2: ApiDeps = { tokens, limiter: new FailureLimiter({ maxFailures: 5, windowMs: 60_000, lockMs: 60_000, now: () => Date.now() }), maxManualS: 300, audit: auditPort(pool), zones: zonesPort(pool), alerts: alertsPort(alerts), command: async () => ({ ok: false, error: 'n/a' }) };
    const app2 = buildApiApp(deps2);
    const op = await mint('operator', 'ack-tester');
    const list = await app2.inject({ method: 'GET', url: '/api/alerts', headers: { authorization: `Bearer ${op}` }, remoteAddress: '10.7.7.7' });
    expect(list.statusCode).toBe(200);
    const id = (list.json().alerts as Array<{ id: number }>).find((a) => a)?.id;
    expect(id).toBeDefined();
    const ack = await app2.inject({ method: 'POST', url: `/api/alerts/${id}/ack`, headers: { authorization: `Bearer ${op}` }, remoteAddress: '10.7.7.7' });
    expect(ack.statusCode).toBe(200);
    const a = await pool.query("SELECT action FROM audit_log WHERE action = 'alert.acknowledged' AND actor = 'api:ack-tester'");
    expect(a.rows).toHaveLength(1);
    await app2.close();
  });

  it('the dashboard page is served with a strict policy; its data still needs a token', async () => {
    const page = await call('GET', '/');
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.headers['content-security-policy']).toMatch(/default-src 'self'/);
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.body).toContain('/app.js');
    expect((await call('GET', '/app.js')).headers['content-type']).toMatch(/javascript/);
    expect((await call('GET', '/style.css')).statusCode).toBe(200);
    expect((await call('GET', '/../package.json')).statusCode).toBe(404);   // no path traversal
    expect((await call('GET', '/api/me')).statusCode).toBe(401);
  });

  it('/api/me tells the dashboard who is signed in and the manual-run cap', async () => {
    const op = await mint('operator', 'dashboard-op');
    const me = await call('GET', '/api/me', op);
    expect(me.json()).toEqual({ name: 'dashboard-op', role: 'operator', maxManualMinutes: 5 });
  });

  it('zones carry live data: newest moisture and the pump state from the last start event', async () => {
    const op = await mint('operator', 'live-view');
    const now = Math.floor(Date.now() / 1000);
    await pool.query("INSERT INTO reading (device_id, zone_id, ts, seq, moisture_pct, temp_c, humidity_pct, flow_lpm) VALUES ('node-1', 1, to_timestamp($1), 7001, 33.5, 26, 61, 0)", [now - 30]);
    await pool.query("INSERT INTO pump_event (zone_id, ts, kind, reason) VALUES (1, to_timestamp($1), 'start', 'manual')", [now - 20]);
    const r = await call('GET', '/api/zones', op);
    const z = (r.json().zones as Array<{ id: number; live: { moisturePct: number; pump: string; readingAtMs: number } }>).find((x) => x.id === 1)!;
    expect(z.live.moisturePct).toBe(33.5);
    expect(z.live.pump).toBe('running');
    expect(Math.abs(z.live.readingAtMs - (now - 30) * 1000)).toBeLessThan(1000);
    await pool.query("INSERT INTO pump_event (zone_id, ts, kind, reason) VALUES (1, to_timestamp($1), 'fault', 'no-flow')", [now - 10]);
    const f = (await call('GET', '/api/zones', op)).json().zones.find((x: { id: number }) => x.id === 1);
    expect(f.live.pump).toBe('fault');
    expect(f.live.fault).toBe('no-flow');
    await pool.query("INSERT INTO pump_event (zone_id, ts, kind, reason) VALUES (1, to_timestamp($1), 'manual', 'fault-cleared')", [now - 5]);
    const c = (await call('GET', '/api/zones', op)).json().zones.find((x: { id: number }) => x.id === 1);
    expect(c.live.pump).toBe('idle');
    expect(c.live.fault).toBeNull();
  });
});
