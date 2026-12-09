// Advisory only: how fast the soil dries and when it reaches the lower threshold.
// Nothing here starts a pump. Pure: samples and thresholds are passed in.
export interface MoistureSample {
  ts: number; // ms
  moisturePct: number;
}

export interface DryingOptions {
  onBelowPct: number; // the lower threshold the owner configured
  minSamples: number;
  minSpanMs: number; // the dry stretch must cover at least this long
  riseThreshold: number; // a rise of this many points between samples marks watering or rain
}

export type DryingResult =
  | { status: 'estimate'; ratePerHour: number; hoursToThreshold: number; confidence: 'low' | 'medium'; note: string }
  | { status: 'not-drying'; note: string }
  | { status: 'insufficient-data'; note: string };

const MIN_R2_MEDIUM = 0.9;

export function estimateDrying(input: readonly MoistureSample[], o: DryingOptions): DryingResult {
  const s = [...input].sort((a, b) => a.ts - b.ts);
  // only the stretch after the last rise: everything before it is not this dry period
  let start = 0;
  for (let i = 1; i < s.length; i++) {
    if (s[i]!.moisturePct - s[i - 1]!.moisturePct >= o.riseThreshold) start = i;
  }
  const seg = s.slice(start);
  const span = seg.length >= 2 ? seg[seg.length - 1]!.ts - seg[0]!.ts : 0;
  if (seg.length < o.minSamples || span < o.minSpanMs) {
    return { status: 'insufficient-data', note: 'Belum cukup data kering untuk memperkirakan; perlu lebih banyak pembacaan setelah penyiraman terakhir.' };
  }

  // least-squares line: moisture against hours from the start of the stretch
  const t0 = seg[0]!.ts;
  const xs = seg.map((p) => (p.ts - t0) / 3_600_000);
  const ys = seg.map((p) => p.moisturePct);
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i]! - mx) ** 2;
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    syy += (ys[i]! - my) ** 2;
  }
  const slope = sxx === 0 ? 0 : sxy / sxx; // percentage points per hour
  if (slope > -0.05) {
    return { status: 'not-drying', note: 'Kelembapan tidak sedang turun; tidak ada perkiraan kebutuhan air.' };
  }
  const r2 = syy === 0 ? 0 : (sxy * sxy) / (sxx * syy);
  const current = ys[n - 1]!;
  const hours = current <= o.onBelowPct ? 0 : (current - o.onBelowPct) / -slope;
  const confidence: 'low' | 'medium' = r2 >= MIN_R2_MEDIUM ? 'medium' : 'low';
  const rate = Math.round(slope * 100) / 100;
  const h = Math.round(hours * 10) / 10;
  return {
    status: 'estimate',
    ratePerHour: rate,
    hoursToThreshold: h,
    confidence,
    note:
      `Saran, tidak diterapkan otomatis: kelembapan turun sekitar ${Math.abs(rate)} poin per jam; ` +
      (h === 0 ? 'sudah di bawah ambang.' : `ambang tercapai sekitar ${h} jam lagi.`) +
      ` Keyakinan ${confidence === 'medium' ? 'sedang' : 'rendah'}.`,
  };
}
