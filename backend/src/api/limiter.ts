// Counts failed authentications per source address. After maxFailures inside windowMs the address
// is refused for lockMs. A success clears that address. Memory only: it resets on restart.
export interface LimiterOptions {
  maxFailures: number;
  windowMs: number;
  lockMs: number;
  now: () => number;
}

export class FailureLimiter {
  private readonly fails = new Map<string, number[]>();
  private readonly lockedUntil = new Map<string, number>();

  constructor(private readonly o: LimiterOptions) {}

  blocked(addr: string): boolean {
    const until = this.lockedUntil.get(addr);
    if (until === undefined) return false;
    if (this.o.now() >= until) {
      this.lockedUntil.delete(addr);
      this.fails.delete(addr);
      return false;
    }
    return true;
  }

  fail(addr: string): void {
    const now = this.o.now();
    const recent = (this.fails.get(addr) ?? []).filter((t) => now - t < this.o.windowMs);
    recent.push(now);
    this.fails.set(addr, recent);
    if (recent.length >= this.o.maxFailures) {
      this.lockedUntil.set(addr, now + this.o.lockMs);
    }
  }

  ok(addr: string): void {
    this.fails.delete(addr);
    this.lockedUntil.delete(addr);
  }
}
