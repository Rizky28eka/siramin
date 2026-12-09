import { daysBetween } from '../domain/water.js';

export interface ReportArgs {
  zoneId: number;
  from: string;
  to: string;
  out: string | undefined;
}

const MAX_DAYS = 366;

// Pure argument parsing for the report command. Returns the problem instead of throwing.
export function parseReportArgs(argv: readonly string[]): { ok: true; args: ReportArgs } | { ok: false; error: string } {
  const get = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const zone = get('--zone');
  const from = get('--from');
  const to = get('--to');
  const out = get('--out');
  if (zone === undefined || !/^\d+$/.test(zone)) return { ok: false, error: '--zone <number> is required' };
  if (from === undefined || to === undefined) return { ok: false, error: '--from <YYYY-MM-DD> and --to <YYYY-MM-DD> are required' };
  try {
    const n = daysBetween(from, to);
    if (n > MAX_DAYS) return { ok: false, error: `the range is longer than ${MAX_DAYS} days` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, args: { zoneId: Number(zone), from, to, out } };
}
