import { DEFAULT_TOKEN_DAYS, MAX_TOKEN_DAYS } from '../api/token-store.js';

export type TokenArgs =
  | { cmd: 'list' }
  | { cmd: 'create'; name: string; role: string; days: number }
  | { cmd: 'rotate' | 'revoke'; id: number };

// Pure parsing for the token command. Returns the problem instead of throwing.
export function parseTokenArgs(argv: readonly string[]): { ok: true; args: TokenArgs } | { ok: false; error: string } {
  const [cmd, ...rest] = argv;
  const get = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const usage = 'usage: npm run token -- create --name <n> --role owner|operator|admin [--days N] | list | rotate --id N | revoke --id N';
  if (cmd === 'list') return { ok: true, args: { cmd: 'list' } };
  if (cmd === 'create') {
    const name = get('--name');
    const role = get('--role');
    const days = get('--days') === undefined ? DEFAULT_TOKEN_DAYS : Number(get('--days'));
    if (!name || name.length > 64) return { ok: false, error: `--name is required (max 64 characters). ${usage}` };
    if (!role) return { ok: false, error: `--role is required. ${usage}` };
    if (!Number.isInteger(days) || days < 1 || days > MAX_TOKEN_DAYS) return { ok: false, error: `--days must be 1..${MAX_TOKEN_DAYS}` };
    return { ok: true, args: { cmd: 'create', name, role, days } };
  }
  if (cmd === 'rotate' || cmd === 'revoke') {
    const id = Number(get('--id'));
    if (!Number.isInteger(id) || id < 1) return { ok: false, error: `--id is required. ${usage}` };
    return { ok: true, args: { cmd, id } };
  }
  return { ok: false, error: usage };
}
