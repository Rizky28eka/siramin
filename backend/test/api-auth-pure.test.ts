import { describe, expect, it } from 'vitest';
import { can, type Permission, type Role } from '../src/api/permissions.js';
import { generateToken, hashSecret, parseToken, secretsEqual } from '../src/api/tokens.js';
import { FailureLimiter } from '../src/api/limiter.js';

describe('roles and permissions (decided on the server)', () => {
  const allow = (r: Role, p: Permission) => can(r, p);
  it('the owner may do everything', () => {
    for (const p of ['read', 'pump', 'clear-fault', 'ack', 'zone-config', 'tokens', 'audit'] as Permission[]) expect(allow('owner', p)).toBe(true);
  });
  it('an operator runs the pump, clears faults and acknowledges alerts, but cannot change rules or tokens', () => {
    expect(allow('operator', 'read')).toBe(true);
    expect(allow('operator', 'pump')).toBe(true);
    expect(allow('operator', 'clear-fault')).toBe(true);
    expect(allow('operator', 'ack')).toBe(true);
    expect(allow('operator', 'zone-config')).toBe(false);
    expect(allow('operator', 'tokens')).toBe(false);
    expect(allow('operator', 'audit')).toBe(false);
  });
  it('an admin reads logs and the state, but does not run the pump or change settings', () => {
    expect(allow('admin', 'read')).toBe(true);
    expect(allow('admin', 'audit')).toBe(true);
    expect(allow('admin', 'pump')).toBe(false);
    expect(allow('admin', 'zone-config')).toBe(false);
  });
  it('an unknown role has no permissions', () => {
    expect(can('device' as Role, 'read')).toBe(false);
  });
});

describe('token format and secrets', () => {
  it('generates a 256-bit secret in the sir_<id>.<secret> form, never reusing a secret', () => {
    const a = generateToken(7);
    const b = generateToken(7);
    expect(a.token).toMatch(/^sir_7\.[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).not.toContain(a.token.split('.')[1]!);     // the hash is not the secret
  });
  it('parses a presented token and rejects anything malformed', () => {
    const sample = 'abcDEF_-x0123456789abcDEF_-x0123456789abcDEF_-';  // 43 characters, like a real secret
    expect(parseToken(`sir_12.${sample}`)).toEqual({ id: 12, secret: sample });
    expect(parseToken('Bearer sir_12.abc')).toBeNull();
    expect(parseToken('sir_x.abc')).toBeNull();
    expect(parseToken('sir_12')).toBeNull();
    expect(parseToken('')).toBeNull();
    expect(parseToken(undefined)).toBeNull();
  });
  it('compares a presented secret with the stored hash in constant time, and only exact matches pass', () => {
    const t = generateToken(1);
    const parsed = parseToken(t.token)!;
    expect(secretsEqual(hashSecret(parsed.secret), t.hash)).toBe(true);
    expect(secretsEqual(hashSecret(parsed.secret + 'x'), t.hash)).toBe(false);
    expect(secretsEqual('short', t.hash)).toBe(false);          // different lengths never match
  });
});

describe('FailureLimiter (brute-force protection per source address)', () => {
  it('locks an address after repeated failures, and frees it after the lock period', () => {
    let now = 0;
    const l = new FailureLimiter({ maxFailures: 3, windowMs: 60_000, lockMs: 15 * 60_000, now: () => now });
    expect(l.blocked('1.2.3.4')).toBe(false);
    l.fail('1.2.3.4'); l.fail('1.2.3.4');
    expect(l.blocked('1.2.3.4')).toBe(false);
    l.fail('1.2.3.4');
    expect(l.blocked('1.2.3.4')).toBe(true);
    expect(l.blocked('5.6.7.8')).toBe(false);                    // other addresses are unaffected
    now = 14 * 60_000;
    expect(l.blocked('1.2.3.4')).toBe(true);
    now = 16 * 60_000;
    expect(l.blocked('1.2.3.4')).toBe(false);
  });
  it('failures spread out over time do not lock', () => {
    let now = 0;
    const l = new FailureLimiter({ maxFailures: 3, windowMs: 60_000, lockMs: 60_000, now: () => now });
    l.fail('a'); now = 30_000; l.fail('a'); now = 70_000; l.fail('a');
    expect(l.blocked('a')).toBe(false);
  });
  it('a success clears the count for that address', () => {
    const l = new FailureLimiter({ maxFailures: 2, windowMs: 60_000, lockMs: 60_000, now: () => 0 });
    l.fail('a'); l.ok('a'); l.fail('a');
    expect(l.blocked('a')).toBe(false);
  });
});

import { parseTokenArgs } from '../src/cli/token-args.js';
describe('token command arguments', () => {
  it('parses create, list, rotate and revoke, and refuses missing or bad values', () => {
    expect(parseTokenArgs(['create', '--name', 'ani', '--role', 'operator', '--days', '30'])).toEqual({ ok: true, args: { cmd: 'create', name: 'ani', role: 'operator', days: 30 } });
    expect(parseTokenArgs(['create', '--name', 'ani', '--role', 'operator']).ok).toBe(true);     // days defaults
    expect(parseTokenArgs(['create', '--role', 'operator'])).toMatchObject({ ok: false });
    expect(parseTokenArgs(['create', '--name', 'x', '--role', 'operator', '--days', '999'])).toMatchObject({ ok: false });
    expect(parseTokenArgs(['rotate', '--id', '3'])).toEqual({ ok: true, args: { cmd: 'rotate', id: 3 } });
    expect(parseTokenArgs(['revoke', '--id', 'x'])).toMatchObject({ ok: false });
    expect(parseTokenArgs(['list'])).toEqual({ ok: true, args: { cmd: 'list' } });
    expect(parseTokenArgs([])).toMatchObject({ ok: false });
  });
});
