import type { Pool, PoolClient } from 'pg';
import { GapDetector, type GapKey } from '../domain/gaps.js';

export interface GapStore {
  latestPerKey(): Promise<Array<GapKey & { seq: number; ts: number }>>;
  addGap(k: GapKey, from: number, to: number): Promise<void>;
  // Marks seq as received if it lies inside a recorded gap. Returns true when it did.
  fill(k: GapKey, seq: number): Promise<boolean>;
}

export interface GapNotifier {
  notify(text: string): Promise<number>;
}

export interface GapTrackerDeps {
  store: GapStore;
  notifier: GapNotifier | null;
  onError: (err: unknown) => void;
}

// Keeps the sequence baseline per device and zone, records every missing range, fills it when
// a late buffered reading arrives, and tells the owner once per gap (not per reading).
export class GapTracker {
  private readonly detector = new GapDetector();
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly d: GapTrackerDeps) {}

  async init(): Promise<void> {
    for (const r of await this.d.store.latestPerKey()) this.detector.seed(r, r.seq, r.ts);
  }

  // Decisions are taken in arrival order (synchronously); storage writes are queued in that order.
  observe(deviceId: string, zoneId: number, seq: number, ts: number): Promise<void> {
    const k = { deviceId, zoneId };
    const o = this.detector.observe(k, seq, ts);
    if (o.kind === 'gap') {
      this.writes = this.writes.then(() => this.recordGap(k, o.from, o.to)).catch((e) => this.d.onError(e));
    } else if (o.kind === 'late') {
      this.writes = this.writes.then(() => this.d.store.fill(k, seq).then(() => undefined)).catch((e) => this.d.onError(e));
    }
    return this.writes;
  }

  flush(): Promise<void> {
    return this.writes;
  }

  private async recordGap(k: GapKey, from: number, to: number): Promise<void> {
    await this.d.store.addGap(k, from, to);
    const n = to - from + 1;
    const text = `Celah data: ${k.deviceId} zona ${k.zoneId}, ${n} pembacaan belum diterima (seq ${from}-${to}). Pembacaan dari buffer offline yang tiba kemudian akan mengisi celah ini.`;
    if (this.d.notifier) await this.d.notifier.notify(text);
  }
}

export class PgGapStore implements GapStore {
  constructor(private readonly pool: Pool) {}

  async latestPerKey(): Promise<Array<GapKey & { seq: number; ts: number }>> {
    const { rows } = await this.pool.query<{ device_id: string; zone_id: number; seq: string; ts: string }>(
      `SELECT DISTINCT ON (device_id, zone_id) device_id, zone_id, seq, extract(epoch FROM ts) AS ts
       FROM reading ORDER BY device_id, zone_id, ts DESC`,
    );
    return rows.map((r) => ({ deviceId: r.device_id, zoneId: r.zone_id, seq: Number(r.seq), ts: Number(r.ts) }));
  }

  async addGap(k: GapKey, from: number, to: number): Promise<void> {
    await this.pool.query('INSERT INTO reading_gap (device_id, zone_id, from_seq, to_seq) VALUES ($1, $2, $3, $4)', [
      k.deviceId,
      k.zoneId,
      from,
      to,
    ]);
  }

  async fill(k: GapKey, seq: number): Promise<boolean> {
    const c: PoolClient = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query<{ id: string; from_seq: string; to_seq: string }>(
        `SELECT id, from_seq, to_seq FROM reading_gap
         WHERE device_id = $1 AND zone_id = $2 AND $3::bigint BETWEEN from_seq AND to_seq FOR UPDATE`,
        [k.deviceId, k.zoneId, seq],
      );
      const g = rows[0];
      if (!g) {
        await c.query('COMMIT');
        return false;
      }
      const from = Number(g.from_seq);
      const to = Number(g.to_seq);
      await c.query('DELETE FROM reading_gap WHERE id = $1', [g.id]);
      if (seq > from) await this.insert(c, k, from, seq - 1);
      if (seq < to) await this.insert(c, k, seq + 1, to);
      await c.query('COMMIT');
      return true;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  private insert(c: PoolClient, k: GapKey, from: number, to: number): Promise<unknown> {
    return c.query('INSERT INTO reading_gap (device_id, zone_id, from_seq, to_seq) VALUES ($1, $2, $3, $4)', [k.deviceId, k.zoneId, from, to]);
  }
}
