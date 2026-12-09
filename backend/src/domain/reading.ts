import { z } from 'zod';

// Payload a sensor node publishes to siramin/<deviceId>/zone/<zone>/reading.
// Values outside the physical range are rejected, not stored as readings.
export const readingSchema = z.object({
  seq: z.number().int().nonnegative(),
  ts: z.number().int().positive(), // unix seconds, device clock
  moisturePct: z.number().min(0).max(100),
  tempC: z.number().min(-20).max(80),
  humidityPct: z.number().min(0).max(100),
  flowLpm: z.number().min(0).max(100),
  tankEmpty: z.boolean(),
});

export type Reading = z.infer<typeof readingSchema>;

export function parseReading(raw: unknown): Reading | null {
  const r = readingSchema.safeParse(raw);
  return r.success ? r.data : null;
}

// A sensor that reports the identical value for `windowSize` readings in a row is stuck.
export function isStuck(values: readonly number[], windowSize = 12): boolean {
  if (values.length < windowSize) return false;
  const tail = values.slice(-windowSize);
  return tail.every((v) => v === tail[0]);
}
