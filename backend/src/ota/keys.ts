import { createPrivateKey, KeyObject } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

export class KeyPolicyError extends Error {}

export interface SigningKey {
  source: 'env' | 'file';
  pem: string;
  keyId: string;
}

// Where the OTA signing key may come from. Nothing is read from the repository tree, and the key
// is never returned in a log line. A secret manager adapter can be added the same way later.
export function loadSigningKey(env: NodeJS.ProcessEnv, repoRoot: string, keyId = env.SIRAMIN_OTA_KEY_ID ?? 'ota-default'): SigningKey {
  let pem: string | undefined;
  let source: 'env' | 'file' | undefined;
  if (env.SIRAMIN_OTA_SIGNING_KEY) {
    pem = env.SIRAMIN_OTA_SIGNING_KEY;
    source = 'env';
  } else if (env.SIRAMIN_OTA_KEY_FILE) {
    const path = resolve(env.SIRAMIN_OTA_KEY_FILE);
    if (!existsSync(path)) throw new KeyPolicyError('key file does not exist');
    const real = realpathSync(path);
    const root = realpathSync(repoRoot);
    const rel = relative(root, real);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      throw new KeyPolicyError('the signing key must live outside the repository');
    }
    pem = readFileSync(real, 'utf8');
    source = 'file';
  }
  if (!pem || !source) throw new KeyPolicyError('no signing key configured (set SIRAMIN_OTA_SIGNING_KEY or SIRAMIN_OTA_KEY_FILE)');
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new KeyPolicyError('the signing key is not a readable private key');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new KeyPolicyError('the signing key must be Ed25519');
  return { source, pem, keyId };
}
