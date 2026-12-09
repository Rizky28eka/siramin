import { createHash, createPrivateKey, createPublicKey, sign, verify, KeyObject } from 'node:crypto';

// The manifest describes one firmware image. The device verifies the signature over the exact
// canonical bytes below before it writes anything to flash. Changing one byte breaks it.
export interface Manifest {
  product: string;
  version: number; // positive integer, strictly increasing: the device refuses an older one (rollback)
  channel: string;
  keyId: string;
  sha256: string;
  size: number;
}

export function buildManifest(p: { image: Buffer; version: number; keyId: string; channel: string; product: string }): Manifest {
  if (!Number.isInteger(p.version) || p.version < 1) throw new Error('version must be a positive integer');
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(p.channel)) throw new Error('channel must be a short lowercase name');
  return {
    product: p.product,
    version: p.version,
    channel: p.channel,
    keyId: p.keyId,
    sha256: createHash('sha256').update(p.image).digest('hex'),
    size: p.image.length,
  };
}

// Fixed key order, no whitespace: the same manifest always yields the same bytes.
export function canonicalManifest(m: Manifest): string {
  return JSON.stringify({ channel: m.channel, keyId: m.keyId, product: m.product, sha256: m.sha256, size: m.size, version: m.version });
}

export function signManifest(m: Manifest, privatePem: string): string {
  const key: KeyObject = createPrivateKey(privatePem);
  return sign(null, Buffer.from(canonicalManifest(m), 'utf8'), key).toString('base64');
}

export function verifyManifest(m: Manifest, signatureB64: string, publicPem: string): boolean {
  try {
    const key = createPublicKey(publicPem);
    return verify(null, Buffer.from(canonicalManifest(m), 'utf8'), key, Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}
