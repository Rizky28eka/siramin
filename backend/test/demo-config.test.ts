import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { DEMO, demoFromConfig } from '../src/domain/demo-config.js';

describe('demo values: every example number is labelled and can be changed', () => {
  it('the defaults are the documented demo values', () => {
    const d = demoFromConfig(loadConfig({}));
    expect(d.gapCapS).toBe(300);
    expect(d.anomaly).toMatchObject({ stuckWindow: 12, jumpPoints: 30, leakFlowLpm: 0.5, leakConsecutive: 3, minRisePoints: 3 });
    expect(d.drying).toMatchObject({ minSamples: 12, riseThreshold: 2 });
    expect(DEMO.label).toMatch(/DEMO/);
  });
  it('an installation can change them by environment, without code changes', () => {
    const d = demoFromConfig(loadConfig({ GAP_CAP_S: '120', ANOMALY_JUMP_POINTS: '20', ANOMALY_LEAK_LPM: '0.8', DRYING_MIN_SAMPLES: '24' }));
    expect(d.gapCapS).toBe(120);
    expect(d.anomaly.jumpPoints).toBe(20);
    expect(d.anomaly.leakFlowLpm).toBe(0.8);
    expect(d.drying.minSamples).toBe(24);
  });
  it('a gap cap of zero or a negative value is refused (it would hide all use)', () => {
    expect(() => loadConfig({ GAP_CAP_S: '0' })).toThrow();
    expect(() => loadConfig({ GAP_CAP_S: '-5' })).toThrow();
  });
});
