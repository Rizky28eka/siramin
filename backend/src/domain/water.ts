// Water-use arithmetic on whole local days ('YYYY-MM-DD'). Pure: no database, no clock.
export interface DayLitres {
  day: string;
  litres: number;
}

const DAY_MS = 86_400_000;

function toMs(day: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) throw new Error(`not a day (YYYY-MM-DD): ${day}`);
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (new Date(ms).toISOString().slice(0, 10) !== day) throw new Error(`not a real calendar day: ${day}`);
  return ms;
}

const fromMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function daysBetween(from: string, to: string): number {
  const a = toMs(from);
  const b = toMs(to);
  if (b < a) throw new Error('the end day is before the start day');
  return (b - a) / DAY_MS + 1;
}

// The period of the same length that ends the day before `from`.
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  const n = daysBetween(from, to);
  const prevTo = toMs(from) - DAY_MS;
  return { from: fromMs(prevTo - (n - 1) * DAY_MS), to: fromMs(prevTo) };
}

// Relative change in percent. Undefined (null) when the previous value is zero: a change from
// nothing is not a meaningful percentage.
export function percentChange(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

export interface WaterSummary {
  from: string;
  to: string;
  days: number;
  daysWithData: number;
  litres: number;
  prevFrom: string;
  prevTo: string;
  prevLitres: number;
  changePct: number | null;
}

// Totals a period and the one before it. daysWithData tells the reader how many of the days
// actually had readings, so a missing day is never read as "no water used".
export function summarizeWater(rows: readonly DayLitres[], from: string, to: string): WaterSummary {
  const prev = previousPeriod(from, to);
  const inRange = (d: string, a: string, b: string) => d >= a && d <= b;
  let litres = 0;
  let prevLitres = 0;
  const withData = new Set<string>();
  for (const r of rows) {
    if (inRange(r.day, from, to)) {
      litres += r.litres;
      withData.add(r.day);
    } else if (inRange(r.day, prev.from, prev.to)) {
      prevLitres += r.litres;
    }
  }
  const round = (x: number) => Math.round(x * 10) / 10;
  return {
    from,
    to,
    days: daysBetween(from, to),
    daysWithData: withData.size,
    litres: round(litres),
    prevFrom: prev.from,
    prevTo: prev.to,
    prevLitres: round(prevLitres),
    changePct: percentChange(litres, prevLitres),
  };
}
