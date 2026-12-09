// Usage (on the server, as the operator):
//   npm run report -- --zone 1 --from 2026-12-01 --to 2026-12-07 --out kebun-a.csv
// Without --out the CSV goes to stdout and the summary to stderr.
import pg from 'pg';
import { loadConfig } from '../config.js';
import { buildWaterReport, writeReportFile } from '../reports/water-report.js';
import { parseReportArgs } from './report-args.js';
import { demoFromConfig } from '../domain/demo-config.js';

async function main(): Promise<number> {
  const parsed = parseReportArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    console.error('usage: npm run report -- --zone <n> --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--out <file.csv>]');
    return 2;
  }
  const cfg = loadConfig();
  if (!cfg.DATABASE_URL) {
    console.error('DATABASE_URL is not set');
    return 1;
  }
  const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL });
  try {
    const r = await buildWaterReport(pool, { ...parsed.args, offsetMin: cfg.UTC_OFFSET_MIN, gapCapS: cfg.GAP_CAP_S, drying: demoFromConfig(cfg).drying });
    if (parsed.args.out) {
      writeReportFile(parsed.args.out, r.csv);
      console.error(`CSV written: ${parsed.args.out}`);
    } else {
      process.stdout.write(r.csv);
    }
    console.error(r.summaryText);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return 1;
  } finally {
    await pool.end();
  }
}

process.exitCode = await main();
