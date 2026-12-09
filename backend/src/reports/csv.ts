// CSV for spreadsheets. Text starting with a formula character is prefixed with an apostrophe,
// so a zone name typed by a user cannot become a formula when the file is opened.
const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let s = v;
  if (FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) || s.startsWith("'") ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>): string {
  const line = (cells: ReadonlyArray<string | number | null | undefined>) => cells.map(csvCell).join(',');
  return [line(header), ...rows.map(line)].map((l) => `${l}\r\n`).join('');
}
