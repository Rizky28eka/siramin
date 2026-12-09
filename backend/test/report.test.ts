import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { csvCell, toCsv } from '../src/reports/csv.js';
import { parseReportArgs } from '../src/cli/report-args.js';

describe('csvCell', () => {
  it('leaves plain values alone and quotes what needs it', () => {
    expect(csvCell('Kebun A')).toBe('Kebun A');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell(12.5)).toBe('12.5');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
  });
  it('neutralises spreadsheet formulas, so a zone name cannot run code when the file is opened', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toMatch(/^"?'=/);
    expect(csvCell('+1+1')).toMatch(/^"?'\+/);
    expect(csvCell('-2')).toMatch(/^"?'-/);
    expect(csvCell('@SUM(A1)')).toMatch(/^"?'@/);
    expect(csvCell(-2)).toBe('-2'); // a real negative number is data, not a formula
  });
  it('builds a CRLF-terminated table with a header', () => {
    expect(toCsv(['zone', 'litres'], [['Kebun A', 4.5], ['B, ekstra', null]])).toBe('zone,litres\r\nKebun A,4.5\r\n"B, ekstra",\r\n');
  });
});

describe('parseReportArgs', () => {
  it('needs a zone, a start and an end day, and a valid range', () => {
    expect(parseReportArgs(['--zone', '1', '--from', '2026-12-01', '--to', '2026-12-07'])).toEqual({
      ok: true,
      args: { zoneId: 1, from: '2026-12-01', to: '2026-12-07', out: undefined },
    });
    expect(parseReportArgs(['--zone', '1', '--from', '2026-12-01', '--to', '2026-12-07', '--out', 'x.csv'])).toMatchObject({ ok: true, args: { out: 'x.csv' } });
    expect(parseReportArgs(['--from', '2026-12-01', '--to', '2026-12-07'])).toMatchObject({ ok: false });
    expect(parseReportArgs(['--zone', 'a', '--from', '2026-12-01', '--to', '2026-12-07'])).toMatchObject({ ok: false });
    expect(parseReportArgs(['--zone', '1', '--from', '2026-12-09', '--to', '2026-12-01'])).toMatchObject({ ok: false });
    expect(parseReportArgs(['--zone', '1', '--from', '2026-02-30', '--to', '2026-03-01'])).toMatchObject({ ok: false });
    expect(parseReportArgs(['--zone', '1', '--from', '2026-01-01', '--to', '2026-12-31'])).toMatchObject({ ok: true }); // 365 days
    expect(parseReportArgs(['--zone', '1', '--from', '2026-01-01', '--to', '2027-01-02'])).toMatchObject({ ok: false }); // 367 days
  });
});

// Written to a fresh temporary folder that is removed afterwards.
export function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'siramin-report-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
export const readBack = (p: string) => readFileSync(p, 'utf8');
