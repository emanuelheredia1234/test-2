import type { BrowserControl } from '../../shared/types';

/** After this long without a viewer or any input, a human hold on the browser is released automatically. */
export const HUMAN_IDLE_RELEASE_MS = 10 * 60_000;

interface Waiter {
  resolve(): void;
  cleanup(): void;
}

/** Who may drive the browser right now; the agent waits here while the owner holds it. */
export class ControlGate {
  private current: BrowserControl = 'agent';
  private waiters = new Set<Waiter>();
  private lastHumanActivity = 0;

  constructor(private readonly idleReleaseMs = HUMAN_IDLE_RELEASE_MS) {}

  get control(): BrowserControl {
    return this.current;
  }

  /** Returns true when the control actually changed. */
  set(control: BrowserControl): boolean {
    if (control !== 'agent' && control !== 'human') return false;
    if (control === this.current) return false;
    this.current = control;
    if (control === 'human') this.touch();
    else {
      const waiting = [...this.waiters];
      this.waiters.clear();
      for (const w of waiting) {
        w.cleanup();
        w.resolve();
      }
    }
    return true;
  }

  /** The owner did something (input, attached or detached a viewer). */
  touch(now = Date.now()): void {
    this.lastHumanActivity = now;
  }

  /** True when the owner holds the browser but has neither watched nor touched it for the idle window. */
  shouldRelease(viewers: number, now = Date.now()): boolean {
    return this.current === 'human' && viewers === 0 && now - this.lastHumanActivity >= this.idleReleaseMs;
  }

  wait(signal?: AbortSignal): Promise<void> {
    if (this.current === 'agent') return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const abortError = () => {
        const reason: unknown = signal?.reason;
        if (reason instanceof Error) return reason;
        const err = new Error(typeof reason === 'string' ? reason : 'aborted');
        err.name = 'AbortError';
        return err;
      };
      if (signal?.aborted) return reject(abortError());
      const onAbort = () => {
        this.waiters.delete(waiter);
        reject(abortError());
      };
      const waiter: Waiter = {
        resolve,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      };
      this.waiters.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
