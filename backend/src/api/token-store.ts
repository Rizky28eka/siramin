import type { Pool } from 'pg';
import { generateToken } from './tokens.js';
import type { Role } from './permissions.js';

export interface TokenRow {
  id: number;
  name: string;
  role: Role;
  tokenHash: string;
  createdAt: string;
  createdBy: string;
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  rotatedFrom: number | null;
}

const COLS = `id, name, role, token_hash, created_at, created_by, expires_at, revoked_at, last_used_at, rotated_from`;
const map = (r: Record<string, unknown>): TokenRow => ({
  id: Number(r.id),
  name: String(r.name),
  role: r.role as Role,
  tokenHash: String(r.token_hash),
  createdAt: new Date(r.created_at as string).toISOString(),
  createdBy: String(r.created_by),
  expiresAt: new Date(r.expires_at as string).toISOString(),
  revokedAt: r.revoked_at ? new Date(r.revoked_at as string).toISOString() : null,
  lastUsedAt: r.last_used_at ? new Date(r.last_used_at as string).toISOString() : null,
  rotatedFrom: r.rotated_from === null || r.rotated_from === undefined ? null : Number(r.rotated_from),
});

export const MAX_TOKEN_DAYS = 365;
export const DEFAULT_TOKEN_DAYS = 90;

export class TokenStore {
  constructor(private readonly pool: Pool) {}

  // Returns the plain token once. It is never stored and cannot be shown again.
  async create(p: { name: string; role: Role; days: number; by: string; rotatedFrom?: number | null }): Promise<{ id: number; token: string; expiresAt: string }> {
    if (!Number.isInteger(p.days) || p.days < 1 || p.days > MAX_TOKEN_DAYS) throw new Error(`days must be 1..${MAX_TOKEN_DAYS}`);
    const ins = await this.pool.query<{ id: string }>(
      `INSERT INTO api_token (name, role, token_hash, created_by, expires_at, rotated_from)
       VALUES ($1, $2, '', $3, now() + make_interval(days => $4), $5) RETURNING id`,
      [p.name, p.role, p.by, p.days, p.rotatedFrom ?? null],
    );
    const id = Number(ins.rows[0]!.id);
    const { token, hash } = generateToken(id);
    const up = await this.pool.query<{ expires_at: string }>('UPDATE api_token SET token_hash = $2 WHERE id = $1 RETURNING expires_at', [id, hash]);
    return { id, token, expiresAt: new Date(up.rows[0]!.expires_at).toISOString() };
  }

  async get(id: number): Promise<TokenRow | null> {
    const { rows } = await this.pool.query(`SELECT ${COLS} FROM api_token WHERE id = $1`, [id]);
    return rows[0] ? map(rows[0]) : null;
  }

  async list(): Promise<TokenRow[]> {
    const { rows } = await this.pool.query(`SELECT ${COLS} FROM api_token ORDER BY id`);
    return rows.map(map);
  }

  // Usable now: not revoked and not expired.
  async findUsable(id: number): Promise<TokenRow | null> {
    const { rows } = await this.pool.query(`SELECT ${COLS} FROM api_token WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()`, [id]);
    return rows[0] ? map(rows[0]) : null;
  }

  async touch(id: number): Promise<void> {
    await this.pool.query('UPDATE api_token SET last_used_at = now() WHERE id = $1', [id]);
  }

  async revoke(id: number): Promise<boolean> {
    const res = await this.pool.query('UPDATE api_token SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [id]);
    return (res.rowCount ?? 0) > 0;
  }

  // New secret, old one revoked at once. Name, role and remaining lifetime carry over.
  async rotate(id: number, by: string): Promise<{ id: number; token: string; expiresAt: string } | null> {
    const old = await this.findUsable(id);
    if (!old) return null;
    const days = Math.max(1, Math.min(MAX_TOKEN_DAYS, Math.ceil((Date.parse(old.expiresAt) - Date.now()) / 86_400_000)));
    const fresh = await this.create({ name: old.name, role: old.role, days, by, rotatedFrom: old.id });
    await this.revoke(old.id);
    return fresh;
  }
}
