import type { Logger } from '../util/log';
import { errorMessage } from '../util/misc';
import type { Viewport } from './runtime';
import { captureJpeg, Screencast } from './screencast';
import type { Tab } from './session';
import type { LiveViewer } from './types';

/** The owner's live view: the attached viewers and the stream of the active tab they see. */
export class LiveView {
  readonly viewers = new Set<LiveViewer>();
  private screencast: Screencast;

  constructor(
    private activeTab: () => Tab | null,
    viewport: () => Viewport,
    private log: Logger,
  ) {
    this.screencast = new Screencast((jpeg) => this.deliver(jpeg, this.viewers), viewport, log);
  }

  get watched(): boolean {
    return this.viewers.size > 0;
  }

  /** Stream the active tab and send its current picture right away, if anyone is watching. */
  async show(to: Iterable<LiveViewer> = this.viewers): Promise<void> {
    const tab = this.activeTab();
    if (!tab || !this.watched) return;
    try {
      await this.screencast.follow(tab);
    } catch (err) {
      this.log.debug('live view could not follow the tab', errorMessage(err));
    }
    await this.sendFrame(to);
  }

  /** Restart the stream, e.g. after the viewport size changed. */
  async restart(): Promise<void> {
    await this.screencast.stop();
    await this.show();
  }

  stop(): Promise<void> {
    return this.screencast.stop();
  }

  setQuality(quality: number): Promise<void> {
    return this.screencast.setQuality(quality);
  }

  async sendFrame(to: Iterable<LiveViewer> = this.viewers): Promise<void> {
    const tab = this.activeTab();
    const viewers = [...to].filter((v) => this.viewers.has(v));
    if (!tab || !viewers.length) return;
    try {
      const jpeg = await captureJpeg(tab, this.screencast.currentQuality);
      this.deliver(jpeg, viewers);
    } catch (err) {
      this.log.debug('could not capture a live frame', errorMessage(err));
    }
  }

  private deliver(jpeg: Buffer, viewers: Iterable<LiveViewer>): void {
    for (const viewer of viewers) {
      try {
        viewer.onFrame(jpeg);
      } catch (err) {
        this.log.debug('live viewer rejected a frame', errorMessage(err));
      }
    }
  }
}
