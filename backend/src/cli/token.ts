// Operator command for tokens, run on the server by the installer or the owner:
//   npm run token -- create --name ani --role operator --days 30
//   npm run token -- list | rotate --id 3 | revoke --id 3
// The plain token is printed once, to stdout only.
import pg from 'pg';
import { loadConfig } from '../config.js';
import { TokenStore } from '../api/token-store.js';
import { isRole } from '../api/permissions.js';
import { parseTokenArgs } from './token-args.js';

async function main(): Promise<number> {
  const parsed = parseTokenArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    return 2;
  }
  const cfg = loadConfig();
  if (!cfg.DATABASE_URL) {
    console.error('DATABASE_URL is not set');
    return 1;
  }
  const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });
  const store = new TokenStore(pool);
  const by = `cli:${process.env.USER ?? 'operator'}`;
  try {
    const a = parsed.args;
    if (a.cmd === 'list') {
      for (const t of await store.list()) {
        console.log(`${t.id}\t${t.name}\t${t.role}\texpires ${t.expiresAt}${t.revokedAt ? '\trevoked' : ''}`);
      }
      return 0;
    }
    if (a.cmd === 'create') {
      if (!isRole(a.role)) { console.error('role must be owner, operator or admin'); return 2; }
      const t = await store.create({ name: a.name, role: a.role, days: a.days, by });
      console.log(t.token);
      console.error(`created token ${t.id} (${a.role}) expires ${t.expiresAt}; shown once`);
      return 0;
    }
    if (a.cmd === 'rotate') {
      const t = await store.rotate(a.id, by);
      if (!t) { console.error('no usable token with that id'); return 1; }
      console.log(t.token);
      console.error(`rotated: new token ${t.id}; the old one no longer works`);
      return 0;
    }
    if (!(await store.revoke(a.id))) { console.error('no active token with that id'); return 1; }
    console.error(`revoked token ${a.id}`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return 1;
  } finally {
    await pool.end();
  }
}

process.exitCode = await main();
