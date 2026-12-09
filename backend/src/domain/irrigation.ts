// Server-side irrigation rule: same hysteresis idea as the firmware, used to
// decide what the server asks a node to do. The node still enforces its own
// safety limits and never depends on this decision.
export interface Rule {
  onBelow: number;
  offAbove: number;
  maxRunSeconds: number;
}

export type Decision = 'start' | 'stop' | 'hold';

export function validateRule(r: Rule): string | null {
  if (r.onBelow < 0 || r.offAbove > 100) return 'threshold out of range 0..100';
  if (r.onBelow >= r.offAbove) return 'onBelow must be lower than offAbove';
  if (r.maxRunSeconds <= 0) return 'maxRunSeconds must be positive';
  return null;
}

export function decide(rule: Rule, moisturePct: number, pumpOn: boolean): Decision {
  if (!pumpOn && moisturePct <= rule.onBelow) return 'start';
  if (pumpOn && moisturePct >= rule.offAbove) return 'stop';
  return 'hold';
}
