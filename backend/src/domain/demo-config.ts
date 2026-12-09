import type { Config } from '../config.js';
import type { AnomalyConfig } from './anomaly.js';

// DEMO VALUES. Every number here is an example chosen for the sandbox, not a measurement.
// They are used until an installation calibrates them (sensor, pump, soil and the owner's rules),
// and each can be changed by its environment variable in .env. Changing them does not need code.
export const DEMO = {
  label: 'DEMO: example values, to be calibrated per installation',
} as const;

export interface DemoValues {
  gapCapS: number; // a reading gap longer than this counts as this long when estimating litres (safe side for the cap)
  anomaly: AnomalyConfig;
  drying: { minSamples: number; riseThreshold: number; minSpanHours: number };
}

export function demoFromConfig(c: Config): DemoValues {
  return {
    gapCapS: c.GAP_CAP_S,
    anomaly: {
      stuckWindow: c.ANOMALY_STUCK_WINDOW,
      jumpPoints: c.ANOMALY_JUMP_POINTS,
      leakFlowLpm: c.ANOMALY_LEAK_LPM,
      leakConsecutive: c.ANOMALY_LEAK_CONSECUTIVE,
      responseWindowMs: c.ANOMALY_RESPONSE_MIN * 60_000,
      minRisePoints: c.ANOMALY_MIN_RISE_POINTS,
      minRunMs: 2 * 60_000,
    },
    drying: {
      minSamples: c.DRYING_MIN_SAMPLES,
      riseThreshold: c.DRYING_RISE_POINTS,
      minSpanHours: 2,
    },
  };
}
