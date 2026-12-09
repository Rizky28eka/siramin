// Signs one firmware image on the build machine, outside the repository:
//   SIRAMIN_OTA_SIGNING_KEY="$(cat ~/keys/ota.pem)" npm run ota-sign -- --image firmware.bin --version 4 --out-dir ~/releases/4
// Writes manifest.json (the exact bytes that were signed) and manifest.sig (base64 Ed25519).
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildManifest, canonicalManifest, signManifest } from '../ota/manifest.js';
import { loadSigningKey } from '../ota/keys.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function main(): number {
  const image = arg('--image');
  const version = Number(arg('--version'));
  const outDir = arg('--out-dir');
  const channel = arg('--channel') ?? 'stable';
  const product = arg('--product') ?? 'siramin-node';
  if (!image || !existsSync(image) || !outDir || !Number.isInteger(version) || version < 1) {
    console.error('usage: npm run ota-sign -- --image <file.bin> --version <n> --out-dir <dir> [--channel stable] [--product siramin-node]');
    return 2;
  }
  let key;
  try {
    key = loadSigningKey(process.env, resolve(process.cwd(), '..'));
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return 1;
  }
  const m = buildManifest({ image: readFileSync(image), version, keyId: key.keyId, channel, product });
  const dir = resolve(outDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), canonicalManifest(m), 'utf8');
  writeFileSync(join(dir, 'manifest.sig'), signManifest(m, key.pem), 'utf8');
  console.error(`signed version ${version} (${m.size} bytes, sha256 ${m.sha256.slice(0, 12)}...) into ${dir}; key source: ${key.source}`);
  return 0;
}

process.exitCode = main();
