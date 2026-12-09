import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { can, isRole, type Permission, type Role } from './permissions.js';
import { hashSecret, parseToken, secretsEqual } from './tokens.js';
import { MAX_TOKEN_DAYS, DEFAULT_TOKEN_DAYS, type TokenStore } from './token-store.js';
import type { FailureLimiter } from './limiter.js';

export interface ZoneLive {
  moisturePct: number | null;
  tempC: number | null;
  humidityPct: number | null;
  flowLpm: number | null;
  readingAtMs: number | null;
  pump: 'running' | 'idle' | 'fault' | 'unknown';
  fault: string | null;
}

export interface ZoneView {
  live?: ZoneLive;
  id: number;
  name: string;
  deviceId: string;
  mode: 'off' | 'manual' | 'auto';
  enabled: boolean;
  onBelow: number;
  offAbove: number;
  maxRunS: number;
  minRestS: number;
}

export interface ApiDeps {
  tokens: TokenStore;
  limiter: FailureLimiter;
  maxManualS: number;
  audit: {
    add(actor: string, action: string, detail: unknown): Promise<void>;
    list(limit: number): Promise<Array<{ id: number; ts: string; actor: string; action: string; detail: unknown }>>;
  };
  zones: {
    list(): Promise<ZoneView[]>;
    get(id: number): Promise<ZoneView | null>;
    patch(id: number, patch: Partial<Pick<ZoneView, 'mode' | 'enabled' | 'onBelow' | 'offAbove' | 'maxRunS' | 'minRestS'>>): Promise<boolean>;
  };
  alerts: {
    active(): Array<{ id: number; type: string; deviceId: string; zoneId: number | null; severity: string; status: string; message: string }>;
    ack(id: number, by: string): boolean;
  };
  // Sends an operator command through the same guarded dispatcher as automatic decisions.
  command(zoneId: number, input: { action: 'on' | 'off' | 'clear-fault'; durationS?: number }, actor: string):
    Promise<{ ok: true; id: number } | { ok: false; error: string; status?: number }>;
}

export interface Principal {
  id: number;
  name: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

const MSG_UNAUTH = 'unauthorized';

export function buildApiApp(d: ApiDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 4096 });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('cache-control', 'no-store');
    return payload;
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  // Operator dashboard: plain files, served with a strict policy. The data behind it still needs a token.
  const headers = {
    'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
  } as const;
  const WEB = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');
  const files: Record<string, string> = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
  const types: Record<string, string> = { 'index.html': 'text/html; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8', 'style.css': 'text/css; charset=utf-8' };
  for (const [url, file] of Object.entries(files)) {
    app.get(url, async (_req, reply) => {
      const body = await readFile(join(WEB, file), 'utf8');
      return reply.headers({ ...headers, 'content-type': types[file]!, 'cache-control': 'no-cache' }).send(body);
    });
  }

  const fail = async (req: FastifyRequest, reply: FastifyReply, why: string) => {
    d.limiter.fail(req.ip);
    // no token, no secret, and no hint which part was wrong: the record says only the source and why
    await d.audit.add(`api:${req.ip}`, 'auth.failed', { path: req.url.split('?')[0], why }).catch(() => undefined);
    return reply.code(401).send({ error: MSG_UNAUTH });
  };

  app.register(async (api) => {
    api.addHook('onRequest', async (req, reply) => {
      if (d.limiter.blocked(req.ip)) return reply.code(429).send({ error: 'too many failed attempts, try again later' });
      const header = req.headers.authorization;
      if (typeof header !== 'string' || !header.startsWith('Bearer ')) return fail(req, reply, 'missing-bearer');
      const parsed = parseToken(header.slice(7));
      if (!parsed) return fail(req, reply, 'malformed');
      const row = await d.tokens.findUsable(parsed.id);
      if (!row) return fail(req, reply, 'unknown-or-expired-or-revoked');
      if (!secretsEqual(hashSecret(parsed.secret), row.tokenHash)) return fail(req, reply, 'bad-secret');
      d.limiter.ok(req.ip);
      req.principal = { id: row.id, name: row.name, role: row.role };
      await d.tokens.touch(row.id).catch(() => undefined);
    });

    const need = (p: Permission) => async (req: FastifyRequest, reply: FastifyReply) => {
      const pr = req.principal;
      if (!pr || !can(pr.role, p)) {
        await d.audit.add(`api:${pr?.name ?? 'unknown'}`, 'auth.forbidden', { path: req.url.split('?')[0], permission: p }).catch(() => undefined);
        return reply.code(403).send({ error: 'forbidden for this role' });
      }
    };
    const actor = (req: FastifyRequest) => `api:${req.principal!.name}`;

    api.get('/api/zones', { preHandler: need('read') }, async () => ({ zones: await d.zones.list() }));

    api.get('/api/me', { preHandler: need('read') }, async (req) => ({
      name: req.principal!.name,
      role: req.principal!.role,
      maxManualMinutes: Math.floor(d.maxManualS / 60),
    }));

    api.get('/api/alerts', { preHandler: need('read') }, async () => ({ alerts: d.alerts.active() }));

    api.post<{ Params: { id: string } }>('/api/alerts/:id/ack', { preHandler: need('ack') }, async (req, reply) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) return reply.code(400).send({ error: 'bad alert id' });
      const ok = d.alerts.ack(id, actor(req));
      if (!ok) return reply.code(404).send({ error: 'no open alert with that id' });
      await d.audit.add(actor(req), 'alert.acknowledged', { id });
      return { ok: true };
    });

    const pumpBody = z.object({
      action: z.enum(['on', 'off']),
      minutes: z.number().int().min(1).optional(),
    });
    api.post<{ Params: { id: string } }>('/api/zones/:id/pump', { preHandler: need('pump') }, async (req, reply) => {
      const zoneId = Number(req.params.id);
      if (!Number.isInteger(zoneId) || zoneId < 1) return reply.code(400).send({ error: 'bad zone id' });
      const body = pumpBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'body must be {action: on|off, minutes?}' });
      const maxMin = Math.floor(d.maxManualS / 60);
      if (body.data.action === 'on') {
        if (body.data.minutes === undefined) return reply.code(400).send({ error: 'an "on" command needs minutes' });
        if (body.data.minutes > maxMin) return reply.code(400).send({ error: `maximum is ${maxMin} minutes per manual command` });
      } else if (body.data.minutes !== undefined) {
        return reply.code(400).send({ error: 'an "off" command has no minutes' });
      }
      const res = await d.command(zoneId, { action: body.data.action, durationS: body.data.minutes ? body.data.minutes * 60 : undefined }, actor(req));
      if (!res.ok) return reply.code(res.status ?? 409).send({ error: res.error });
      return { ok: true, commandId: res.id };
    });

    api.post<{ Params: { id: string } }>('/api/zones/:id/clear-fault', { preHandler: need('clear-fault') }, async (req, reply) => {
      const zoneId = Number(req.params.id);
      if (!Number.isInteger(zoneId) || zoneId < 1) return reply.code(400).send({ error: 'bad zone id' });
      const res = await d.command(zoneId, { action: 'clear-fault' }, actor(req));
      if (!res.ok) return reply.code(res.status ?? 409).send({ error: res.error });
      return { ok: true, commandId: res.id };
    });

    const zonePatch = z.object({
      mode: z.enum(['off', 'manual', 'auto']).optional(),
      enabled: z.boolean().optional(),
      onBelow: z.number().min(0).max(100).optional(),
      offAbove: z.number().min(0).max(100).optional(),
      maxRunS: z.number().int().min(1).max(3600).optional(),
      minRestS: z.number().int().min(0).max(86_400).optional(),
    }).strict();
    api.patch<{ Params: { id: string } }>('/api/zones/:id', { preHandler: need('zone-config') }, async (req, reply) => {
      const zoneId = Number(req.params.id);
      const body = zonePatch.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'body has unknown or invalid fields' });
      if (Object.keys(body.data).length === 0) return reply.code(400).send({ error: 'nothing to change' });
      const before = await d.zones.get(zoneId);
      if (!before) return reply.code(404).send({ error: 'no such zone' });
      const next = { ...body.data };
      if ((next.onBelow ?? before.onBelow) >= (next.offAbove ?? before.offAbove)) return reply.code(400).send({ error: 'onBelow must be lower than offAbove' });
      if (!(await d.zones.patch(zoneId, next))) return reply.code(409).send({ error: 'zone was not changed' });
      await d.audit.add(actor(req), 'zone.config', { zoneId, from: pick(before, Object.keys(next)), to: next });
      return { ok: true };
    });

    // ---- tokens: owner only ----
    const tokenBody = z.object({
      name: z.string().min(1).max(64),
      role: z.string().refine(isRole, 'role must be owner, operator or admin'),
      days: z.number().int().min(1).max(MAX_TOKEN_DAYS).optional(),
    });
    api.post('/api/tokens', { preHandler: need('tokens') }, async (req, reply) => {
      const body = tokenBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'body must be {name, role, days?}' });
      const t = await d.tokens.create({ name: body.data.name, role: body.data.role as Role, days: body.data.days ?? DEFAULT_TOKEN_DAYS, by: actor(req) });
      await d.audit.add(actor(req), 'token.created', { id: t.id, name: body.data.name, role: body.data.role, expiresAt: t.expiresAt });
      return reply.code(201).send({ id: t.id, token: t.token, expiresAt: t.expiresAt, note: 'shown once; store it now' });
    });
    api.get('/api/tokens', { preHandler: need('tokens') }, async () => ({
      tokens: (await d.tokens.list()).map((t) => ({
        id: t.id, name: t.name, role: t.role, createdAt: t.createdAt, createdBy: t.createdBy,
        expiresAt: t.expiresAt, revokedAt: t.revokedAt, lastUsedAt: t.lastUsedAt, rotatedFrom: t.rotatedFrom,
      })),
    }));
    api.post<{ Params: { id: string } }>('/api/tokens/:id/rotate', { preHandler: need('tokens') }, async (req, reply) => {
      const id = Number(req.params.id);
      const t = await d.tokens.rotate(id, actor(req));
      if (!t) return reply.code(404).send({ error: 'no usable token with that id' });
      await d.audit.add(actor(req), 'token.rotated', { oldId: id, newId: t.id });
      return reply.code(201).send({ id: t.id, token: t.token, expiresAt: t.expiresAt, note: 'shown once; the old token no longer works' });
    });
    api.delete<{ Params: { id: string } }>('/api/tokens/:id', { preHandler: need('tokens') }, async (req, reply) => {
      const id = Number(req.params.id);
      if (!(await d.tokens.revoke(id))) return reply.code(404).send({ error: 'no active token with that id' });
      await d.audit.add(actor(req), 'token.revoked', { id });
      return { ok: true };
    });

    api.get<{ Querystring: { limit?: string } }>('/api/audit', { preHandler: need('audit') }, async (req) => {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50) || 50));
      return { entries: await d.audit.list(limit) };
    });
  });

  return app;
}

function pick<T extends object>(o: T, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = (o as Record<string, unknown>)[k];
  return out;
}
