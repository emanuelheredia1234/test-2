export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
  /** ± fraction of random jitter so many tabs do not reconnect in lockstep. */
  jitter: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 500, maxMs: 15_000, jitter: 0.2 };

/** Delay before reconnect attempt `attempt` (0-based): 0.5 s, 1 s, 2 s, 4 s … capped at 15 s, jittered. */
export function backoffDelay(attempt: number, opts: BackoffOptions = DEFAULT_BACKOFF, random: () => number = Math.random): number {
  const raw = Math.min(opts.maxMs, opts.baseMs * 2 ** Math.max(0, Math.min(attempt, 20)));
  const spread = raw * opts.jitter;
  return Math.max(0, Math.round(raw - spread + random() * spread * 2));
}
