export interface RateRule {
  windowMs: number;
  max: number;
}

/**
 * Sliding-window limiter over several windows at once (e.g. 5 per minute AND 30 per day), in memory.
 * The key map is bounded: expired keys are swept and, if it is still full, the least recently used keys go first
 * (forgetting a key only ever lets someone through sooner, never blocks anyone wrongly).
 */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly longest: number;
  private readonly keep: number;

  constructor(
    private readonly rules: RateRule[],
    private readonly maxKeys = 10_000,
  ) {
    if (rules.length === 0) throw new Error('SlidingWindowLimiter needs at least one rule');
    this.longest = Math.max(...rules.map((r) => r.windowMs));
    this.keep = Math.max(...rules.map((r) => r.max));
  }

  /** true when one more hit for `key` would stay within every rule. Does not count anything. */
  allows(key: string, now = Date.now()): boolean {
    const stamps = this.hits.get(key);
    if (!stamps) return true;
    return this.rules.every((rule) => countSince(stamps, now - rule.windowMs) < rule.max);
  }

  /** Count one hit for `key`. */
  record(key: string, now = Date.now()): void {
    const stamps = (this.hits.get(key) ?? []).filter((t) => t > now - this.longest);
    stamps.push(now);
    if (stamps.length > this.keep) stamps.splice(0, stamps.length - this.keep);
    this.hits.delete(key); // re-insert so Map order is least-recently-used first
    if (this.hits.size >= this.maxKeys) this.evict(now);
    this.hits.set(key, stamps);
  }

  /** Number of keys currently remembered. */
  get size(): number {
    return this.hits.size;
  }

  private evict(now: number): void {
    for (const [key, stamps] of this.hits) {
      if ((stamps[stamps.length - 1] ?? 0) <= now - this.longest) this.hits.delete(key);
    }
    // Still full: drop the least recently used tenth in one go so this sweep stays rare.
    if (this.hits.size >= this.maxKeys) {
      let drop = Math.max(1, Math.ceil(this.maxKeys / 10));
      for (const key of this.hits.keys()) {
        if (drop-- <= 0) break;
        this.hits.delete(key);
      }
    }
  }
}

function countSince(stamps: number[], since: number): number {
  let n = 0;
  for (let i = stamps.length - 1; i >= 0 && stamps[i]! > since; i--) n++;
  return n;
}
