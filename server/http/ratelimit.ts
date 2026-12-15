/**
 * Fixed-window counters keyed by an arbitrary string (usually "<bucket>:<ip>"). In-memory on purpose: limits
 * only need to hold within one process, and a restart forgetting them is harmless.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly windowMs: number,
    private readonly max: number,
  ) {}

  /** Count one hit. Returns false when the key is over its limit for the current window. */
  hit(key: string, now = Date.now()): boolean {
    const w = this.current(key, now);
    w.count++;
    return w.count <= this.max;
  }

  /** true when the key has already used up its window (without counting a hit). */
  exhausted(key: string, now = Date.now()): boolean {
    const w = this.windows.get(key);
    return Boolean(w && w.resetAt > now && w.count >= this.max);
  }

  reset(key: string): void {
    this.windows.delete(key);
  }

  /** Seconds until the key's window ends (for Retry-After). */
  retryAfter(key: string, now = Date.now()): number {
    const w = this.windows.get(key);
    return w ? Math.max(1, Math.ceil((w.resetAt - now) / 1000)) : 1;
  }

  private current(key: string, now: number): { count: number; resetAt: number } {
    let w = this.windows.get(key);
    if (!w || w.resetAt <= now) {
      if (this.windows.size > 5000) this.sweep(now);
      w = { count: 0, resetAt: now + this.windowMs };
      this.windows.set(key, w);
    }
    return w;
  }

  private sweep(now: number): void {
    for (const [key, w] of this.windows) if (w.resetAt <= now) this.windows.delete(key);
  }
}
