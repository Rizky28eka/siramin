// Detects missing readings from the per-zone sequence number. Pure: no storage, no time source.
export interface GapKey {
  deviceId: string;
  zoneId: number;
}

export type Observation =
  | { kind: 'first' }
  | { kind: 'in-order' }
  | { kind: 'duplicate' }
  | { kind: 'reset' } // the node restarted and counts from a lower number: not a loss
  | { kind: 'late'; seq: number } // an older reading arriving late (buffered): may fill a gap
  | { kind: 'gap'; from: number; to: number }; // readings from..to (inclusive) have not arrived

interface Base {
  seq: number;
  ts: number;
}

export class GapDetector {
  private readonly base = new Map<string, Base>();

  private static id(k: GapKey): string {
    return `${k.deviceId}|${k.zoneId}`;
  }

  // Set the baseline from what is already stored, so a restart does not re-report old gaps.
  seed(k: GapKey, seq: number, ts: number): void {
    this.base.set(GapDetector.id(k), { seq, ts });
  }

  observe(k: GapKey, seq: number, ts: number): Observation {
    const key = GapDetector.id(k);
    const b = this.base.get(key);
    if (!b) {
      this.base.set(key, { seq, ts });
      return { kind: 'first' };
    }
    if (seq === b.seq + 1) {
      this.base.set(key, { seq, ts });
      return { kind: 'in-order' };
    }
    if (seq > b.seq + 1) {
      this.base.set(key, { seq, ts });
      return { kind: 'gap', from: b.seq + 1, to: seq - 1 };
    }
    if (seq === b.seq) return { kind: 'duplicate' };
    // seq is older than the newest one seen
    if (ts > b.ts) {
      this.base.set(key, { seq, ts });
      return { kind: 'reset' };
    }
    return { kind: 'late', seq };
  }
}
