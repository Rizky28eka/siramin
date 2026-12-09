import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// API tokens: "sir_<id>.<secret>". The secret is 256 random bits; only its SHA-256 is stored.
// A 256-bit random secret does not need a slow hash: there is nothing to guess from it.
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function generateToken(id: number): { token: string; hash: string } {
  const secret = randomBytes(32).toString('base64url'); // 43 characters
  return { token: `sir_${id}.${secret}`, hash: hashSecret(secret) };
}

export function parseToken(header: string | undefined): { id: number; secret: string } | null {
  if (!header) return null;
  const m = /^sir_(\d{1,12})\.([A-Za-z0-9_-]{20,128})$/.exec(header);
  return m ? { id: Number(m[1]), secret: m[2]! } : null;
}

// Constant-time comparison of two hex digests. Different lengths never match.
export function secretsEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}
