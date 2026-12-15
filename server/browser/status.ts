import type { BrowserStatus } from '../../shared/types';
import type { EventBus } from '../events';
import type { Logger } from '../util/log';
import { errorMessage } from '../util/misc';
import type { LiveViewer } from './types';

const MIN_INTERVAL_MS = 250;

/**
 * Fans status changes out to onStatus listeners, live viewers and the event bus (ephemeral "browser" event),
 * at most once per 250 ms; a change inside the window is delivered at its end, so the latest status always arrives.
 */
export class StatusBroadcaster {
  readonly listeners = new Set<(status: BrowserStatus) => void>();
  private timer: NodeJS.Timeout | null = null;
  private lastSent = 0;

  constructor(
    private snapshot: () => BrowserStatus,
    private viewers: () => Iterable<LiveViewer>,
    private bus: EventBus,
    private log: Logger,
  ) {}

  changed(): void {
    if (this.timer) return;
    const wait = Math.max(0, this.lastSent + MIN_INTERVAL_MS - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, wait);
    this.timer.unref?.();
  }

  private flush(): void {
    this.lastSent = Date.now();
    let status: BrowserStatus;
    try {
      status = this.snapshot();
    } catch (err) {
      this.log.warn('could not build the browser status', errorMessage(err));
      return;
    }
    for (const fn of this.listeners) {
      try {
        fn(status);
      } catch (err) {
        this.log.warn('browser status listener failed', errorMessage(err));
      }
    }
    for (const viewer of this.viewers()) {
      try {
        viewer.onStatus(status);
      } catch (err) {
        this.log.debug('live viewer rejected a status update', errorMessage(err));
      }
    }
    this.bus.ephemeral('browser', { ...status });
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
