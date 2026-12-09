import type { Pool } from 'pg';
import type { Reading } from '../domain/reading.js';

export interface ReadingStore {
  // Returns true when the reading was new, false when it was a duplicate.
  save(deviceId: string, zoneId: number, reading: Reading): Promise<boolean>;
}

export class PgReadingStore implements ReadingStore {
  constructor(private readonly pool: Pool) {}

  async save(deviceId: string, zoneId: number, r: Reading): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO reading
         (device_id, zone_id, ts, seq, moisture_pct, temp_c, humidity_pct, flow_lpm, tank_empty)
       VALUES ($1, $2, to_timestamp($3), $4, $5, $6, $7, $8, $9)
       ON CONFLICT DO NOTHING`,
      [deviceId, zoneId, r.ts, r.seq, r.moisturePct, r.tempC, r.humidityPct, r.flowLpm, r.tankEmpty],
    );
    // Any valid reading proves the device is alive (also a replayed duplicate).
    await this.pool.query(
      `UPDATE device SET last_seen_at = now(),
              state = CASE WHEN state IN ('registered','offline') THEN 'active' ELSE state END
       WHERE id = $1 AND state <> 'deactivated'`,
      [deviceId],
    );
    return (res.rowCount ?? 0) > 0;
  }
}
