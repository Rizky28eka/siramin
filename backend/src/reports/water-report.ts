import { writeFileSync } from 'node:fs';
import type { Pool } from 'pg';
import { daysBetween, summarizeWater, type WaterSummary } from '../domain/water.js';
import { toCsv } from './csv.js';
import { dailyLitres, localRange } from './water-sql.js';
import { estimateDrying, type DryingResult } from '../domain/drying.js';

export interface WaterReport {
  zoneName: string;
  csv: string;
  summary: WaterSummary;
  summaryText: string;
  drying: DryingResult;
}

function dayList(from: string, to: string): string[] {
  const out: string[] = [];
  const start = Date.parse(`${from}T00:00:00Z`);
  for (let i = 0; i < daysBetween(from, to); i++) {
    out.push(new Date(start + i * 86_400_000).toISOString().slice(0, 10));
  }
  return out;
}

// One row per local day. A day without readings has an empty litres cell and has_data = 0:
// a missing day is never written as zero water used.
export async function buildWaterReport(
  pool: Pool,
  p: { zoneId: number; from: string; to: string; offsetMin: number; gapCapS?: number; drying?: { minSamples: number; riseThreshold: number; minSpanHours: number } },
): Promise<WaterReport> {
  const z = await pool.query<{ name: string; on_below: number }>('SELECT name, on_below FROM zone WHERE id = $1', [p.zoneId]);
  if (!z.rows[0]) throw new Error(`zone ${p.zoneId} does not exist`);
  const zoneName = z.rows[0].name;
  // the drying estimate looks at the 48 hours up to the end of the report's last day
  const { end } = localRange(p.to, p.to, p.offsetMin);
  const endMs = Date.parse(end);
  const m = await pool.query<{ ts_ms: string; moisture_pct: number }>(
    `SELECT extract(epoch FROM ts) * 1000 AS ts_ms, moisture_pct FROM reading
     WHERE zone_id = $1 AND ts >= $2::timestamptz AND ts < $3::timestamptz AND moisture_pct IS NOT NULL ORDER BY ts`,
    [p.zoneId, new Date(endMs - 48 * 3_600_000).toISOString(), end],
  );
  const drying = estimateDrying(
    m.rows.map((r) => ({ ts: Number(r.ts_ms), moisturePct: Number(r.moisture_pct) })),
    { onBelowPct: Number(z.rows[0].on_below), minSamples: p.drying?.minSamples ?? 12, minSpanMs: (p.drying?.minSpanHours ?? 2) * 3_600_000, riseThreshold: p.drying?.riseThreshold ?? 2 },
  );
  const gapCapS = p.gapCapS ?? 300;
  const daily = await dailyLitres(pool, p.zoneId, p.from, p.to, p.offsetMin, gapCapS);
  const byDay = new Map(daily.map((d) => [d.day, d.litres]));
  const rows = dayList(p.from, p.to).map((day) => {
    const litres = byDay.get(day);
    return [p.zoneId, zoneName, day, litres === undefined ? '' : Math.round(litres * 10) / 10, litres === undefined ? 0 : 1];
  });
  const summary = summarizeWater(daily, p.from, p.to);
  const change = summary.changePct === null ? 'tidak dapat dihitung (periode pembanding kosong)' : `${summary.changePct > 0 ? '+' : ''}${summary.changePct} %`;
  const summaryText =
    `Zona ${p.zoneId} (${zoneName}), ${summary.from} s.d. ${summary.to}: ${summary.litres} L dalam ${summary.days} hari ` +
    `(${summary.daysWithData} hari berdata).\n` +
    `Periode pembanding ${summary.prevFrom} s.d. ${summary.prevTo}: ${summary.prevLitres} L. Perubahan: ${change}.\n` +
    `Perkiraan dari debit; celah data lebih dari ${gapCapS} detik dihitung ${gapCapS} detik (nilai DEMO bila belum dikalibrasi).\n` +
    drying.note;
  return {
    zoneName,
    csv: toCsv(['zone_id', 'zone_name', 'day', 'litres', 'has_data'], rows),
    summary,
    summaryText,
    drying,
  };
}

export function writeReportFile(path: string, csv: string): void {
  // a UTF-8 byte-order mark makes spreadsheets read the file as UTF-8
  writeFileSync(path, `\uFEFF${csv}`, 'utf8');
}
