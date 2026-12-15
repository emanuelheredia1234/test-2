import type { Page, Request } from 'playwright-core';

/** Requests older than this are treated as long-lived (polling, streaming) and do not hold up settling. */
const STALE_REQUEST_MS = 2_000;
const QUIET_MS = 300;
const MAX_QUIET_WAIT_MS = 3_000;
export const NAVIGATION_TIMEOUT_MS = 30_000;

/** Network and navigation bookkeeping for one page, used to decide when the page has settled after an action. */
export class PageActivity {
  private inflight = new Map<Request, number>();
  lastActivity = Date.now();
  /** Increments on every main-frame navigation commit (including same-document URL changes). */
  navSeq = 0;
  mainNavPending = false;
  /** HTTP status of the latest main-document response; null for local documents. */
  mainStatus: number | null = null;

  constructor(private page: Page) {
    page.on('request', (req) => {
      this.inflight.set(req, Date.now());
      this.lastActivity = Date.now();
      if (this.isMainNavigation(req)) this.mainNavPending = true;
    });
    const done = (req: Request) => {
      this.inflight.delete(req);
      this.lastActivity = Date.now();
    };
    page.on('requestfinished', done);
    page.on('requestfailed', (req) => {
      done(req);
      if (this.isMainNavigation(req)) this.mainNavPending = false;
    });
    page.on('response', (res) => {
      if (this.isMainNavigation(res.request())) this.mainStatus = res.status();
    });
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      this.navSeq++;
      this.mainNavPending = false;
      this.lastActivity = Date.now();
      if (!/^https?:/i.test(frame.url())) this.mainStatus = null;
    });
  }

  private isMainNavigation(req: Request): boolean {
    try {
      return req.isNavigationRequest() && req.frame() === this.page.mainFrame();
    } catch {
      return false; // service-worker requests have no frame
    }
  }

  /** Requests started recently and still running. */
  recentInflight(now = Date.now()): number {
    let n = 0;
    for (const started of this.inflight.values()) if (now - started < STALE_REQUEST_MS) n++;
    return n;
  }
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface SettleResult {
  navigated: boolean;
  /** Still loading when the bound was reached. */
  timedOut: boolean;
}

/**
 * Wait for the page to settle after an action: when a main-frame navigation started (or committed) since `navSeqBefore`,
 * wait for it (≤ 30 s) and its load event; then wait for a short network-quiet period, bounded to ~3 s.
 */
export async function settle(page: Page, activity: PageActivity, navSeqBefore: number, maxQuietMs = MAX_QUIET_WAIT_MS): Promise<SettleResult> {
  await delay(60);
  if (page.isClosed()) return { navigated: false, timedOut: false };
  const navigating = activity.mainNavPending || activity.navSeq !== navSeqBefore;
  let timedOut = false;
  if (navigating) {
    const deadline = Date.now() + NAVIGATION_TIMEOUT_MS;
    while (activity.mainNavPending && Date.now() < deadline && !page.isClosed()) await delay(50);
    if (activity.mainNavPending) timedOut = true;
    const remaining = () => Math.max(1, deadline - Date.now());
    await page.waitForLoadState('domcontentloaded', { timeout: remaining() }).catch(() => {
      timedOut = true;
    });
    await page.waitForLoadState('load', { timeout: Math.min(remaining(), 5_000) }).catch(() => undefined);
  }
  const quietDeadline = Date.now() + maxQuietMs;
  while (Date.now() < quietDeadline && !page.isClosed()) {
    const now = Date.now();
    const idleFor = now - activity.lastActivity;
    if ((activity.recentInflight(now) === 0 && idleFor >= QUIET_MS) || idleFor >= 1_000) break;
    await delay(50);
  }
  return { navigated: activity.navSeq !== navSeqBefore, timedOut };
}
