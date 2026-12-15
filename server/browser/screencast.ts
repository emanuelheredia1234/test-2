import type { Logger } from '../util/log';
import { clamp, errorMessage } from '../util/misc';
import type { Tab } from './session';

const MIN_FRAME_INTERVAL_MS = Math.round(1000 / 12);

interface ScreencastFrame {
  data: string;
  sessionId: number;
}

/** JPEG of the tab's viewport through DevTools (no script or style is injected into the page). */
export async function captureJpeg(tab: Tab, quality: number): Promise<Buffer> {
  if (tab.cdp) {
    const shot = await tab.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality, optimizeForSpeed: true });
    return Buffer.from(shot.data, 'base64');
  }
  return tab.page.screenshot({ type: 'jpeg', quality, caret: 'initial' });
}

/**
 * Streams the active tab to live viewers with CDP Page.startScreencast while at least one viewer is attached.
 * Frames are acknowledged immediately and forwarded at most ~12 per second; the newest skipped frame is sent
 * once the interval has passed, so the viewer always ends on the latest picture.
 */
export class Screencast {
  private tab: Tab | null = null;
  private quality = 60;
  private lastSent = 0;
  private pending: Buffer | null = null;
  private timer: NodeJS.Timeout | null = null;
  private handler: ((frame: ScreencastFrame) => void) | null = null;

  constructor(
    private deliver: (jpeg: Buffer) => void,
    private viewport: () => { width: number; height: number },
    private log: Logger,
  ) {}

  get currentQuality(): number {
    return this.quality;
  }

  /** Stream `tab` (stopping any other stream). */
  async follow(tab: Tab): Promise<void> {
    if (this.tab === tab && this.handler) return;
    await this.stop();
    const cdp = tab.cdp;
    if (!cdp) return;
    this.tab = tab;
    const handler = (frame: ScreencastFrame) => {
      void cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => undefined);
      if (this.tab !== tab) return;
      this.push(Buffer.from(frame.data, 'base64'));
    };
    this.handler = handler;
    cdp.on('Page.screencastFrame', handler);
    const { width, height } = this.viewport();
    try {
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: this.quality, maxWidth: width, maxHeight: height, everyNthFrame: 1 });
    } catch (err) {
      this.log.warn('could not start the live view stream', errorMessage(err));
    }
  }

  async stop(): Promise<void> {
    const tab = this.tab;
    const handler = this.handler;
    this.tab = null;
    this.handler = null;
    this.pending = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!tab?.cdp || !handler) return;
    tab.cdp.off('Page.screencastFrame', handler);
    await tab.cdp.send('Page.stopScreencast').catch(() => undefined);
  }

  /** Change the JPEG quality (20–90) and restart the stream if one is running. */
  async setQuality(quality: number): Promise<void> {
    const q = Math.round(clamp(quality, 20, 90));
    if (q === this.quality) return;
    this.quality = q;
    const tab = this.tab;
    if (tab) {
      await this.stop();
      await this.follow(tab);
    }
  }

  private push(jpeg: Buffer): void {
    const wait = this.lastSent + MIN_FRAME_INTERVAL_MS - Date.now();
    if (wait <= 0 && !this.timer) {
      this.send(jpeg);
      return;
    }
    this.pending = jpeg;
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        const next = this.pending;
        this.pending = null;
        if (next) this.send(next);
      }, Math.max(0, wait));
    }
  }

  private send(jpeg: Buffer): void {
    this.lastSent = Date.now();
    this.deliver(jpeg);
  }
}
