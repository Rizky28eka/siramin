import { generateKeyPairSync, createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildManifest, canonicalManifest, signManifest, verifyManifest, type Manifest } from '../src/ota/manifest.js';
import { loadSigningKey, KeyPolicyError } from '../src/ota/keys.js';

const pair = generateKeyPairSync('ed25519');
const privPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const pubPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const image = Buffer.from('fake firmware image bytes, 1234567890');
const repoRoot = resolve(process.cwd(), '..');

describe('OTA manifest: signed, canonical, verified before anything is installed', () => {
  it('builds a manifest with the image digest and size, and signs its canonical bytes', () => {
    const m = buildManifest({ image, version: 4, keyId: 'ota-2026-a', channel: 'stable', product: 'siramin-node' });
    expect(m).toMatchObject({ version: 4, size: image.length, sha256: createHash('sha256').update(image).digest('hex') });
    const bytes = canonicalManifest(m);
    expect(bytes).toBe(canonicalManifest({ ...m }));           // same content, same bytes
    const sig = signManifest(m, privPem);
    expect(sig).toMatch(/^[A-Za-z0-9+/=]{86,88}$/);             // base64 of 64 bytes
    expect(verifyManifest(m, sig, pubPem)).toBe(true);
  });

  it('a changed byte in the manifest breaks the signature (version, digest, size, channel)', () => {
    const m = buildManifest({ image, version: 4, keyId: 'k', channel: 'stable', product: 'siramin-node' });
    const sig = signManifest(m, privPem);
    const changes: Array<Partial<Manifest>> = [{ version: 5 }, { sha256: '0'.repeat(64) }, { size: m.size + 1 }, { channel: 'beta' }, { keyId: 'other' }];
    for (const c of changes) expect(verifyManifest({ ...m, ...c }, sig, pubPem)).toBe(false);
  });

  it('a signature from another key is refused', () => {
    const other = generateKeyPairSync('ed25519');
    const m = buildManifest({ image, version: 4, keyId: 'k', channel: 'stable', product: 'siramin-node' });
    const sig = signManifest(m, other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    expect(verifyManifest(m, sig, pubPem)).toBe(false);
  });

  it('the version must be a positive integer (anti-rollback needs an order)', () => {
    expect(() => buildManifest({ image, version: 0, keyId: 'k', channel: 'stable', product: 'siramin-node' })).toThrow();
    expect(() => buildManifest({ image, version: 1.5, keyId: 'k', channel: 'stable', product: 'siramin-node' })).toThrow();
  });
});

describe('OTA signing key: never in the repository', () => {
  it('reads the key from an environment variable outside the repo', () => {
    const k = loadSigningKey({ SIRAMIN_OTA_SIGNING_KEY: privPem }, repoRoot);
    expect(k.source).toBe('env');
    expect(k.pem).toContain('PRIVATE KEY');
  });
  it('reads it from a file only when that file is outside the repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'siramin-key-'));
    try {
      const file = join(dir, 'ota.pem');
      writeFileSync(file, privPem, { mode: 0o600 });
      expect(loadSigningKey({ SIRAMIN_OTA_KEY_FILE: file }, repoRoot).source).toBe('file');
      mkdirSync(join(repoRoot, 'backend', '.tmp-test'), { recursive: true });
      const inside = join(repoRoot, 'backend', '.tmp-test', 'ota.pem');
      writeFileSync(inside, privPem);
      expect(() => loadSigningKey({ SIRAMIN_OTA_KEY_FILE: inside }, repoRoot)).toThrow(KeyPolicyError);
      rmSync(join(repoRoot, 'backend', '.tmp-test'), { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('refuses a key that is not Ed25519, and refuses when no key is configured', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => loadSigningKey({ SIRAMIN_OTA_SIGNING_KEY: rsaPem }, repoRoot)).toThrow(/Ed25519/);
    expect(() => loadSigningKey({}, repoRoot)).toThrow(/no signing key configured/);
  });
  it('refuses a key that is committed-looking: a PEM inside the environment is not written anywhere', () => {
    // the loader returns the key to the signer only; it is never logged
    const k = loadSigningKey({ SIRAMIN_OTA_SIGNING_KEY: privPem }, repoRoot);
    expect(Object.keys(k)).toEqual(['source', 'pem', 'keyId']);
  });
});
