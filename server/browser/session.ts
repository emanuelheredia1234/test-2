import type { BrowserContext, CDPSession, Dialog, Download, Page } from 'playwright-core';
import type { TabInfo } from '../../shared/types';
import type { Logger } from '../util/log';
import { errorMessage, truncate } from '../util/misc';
import { isPrivateAddress } from '../util/net';
import type { UrlGuard } from './guard';
import { PageActivity } from './settle';

const MAX_TABS = 8;

export interface Tab {
  id: string;
  page: Page;
  /** Raw DevTools session for this tab (request guard, screenshots, screencast); null if it could not be opened. */
  cdp: CDPSession | null;
  activity: PageActivity;
  lastActive: number;
  title: string;
  crashed: boolean;
  /** Settles once the latest main-frame navigation has been checked against the URL guard. */
  verified: Promise<void>;
}

export interface SessionEvents {
  notice(text: string): void;
  /** url / title / tab list changed. */
  changed(): void;
  /** Another tab became the active one. */
  activated(tab: Tab): void;
  /** Something may have changed cookies or storage. */
  dirty(): void;
  download(download: Download): void;
}

export interface SessionOptions {
  context: BrowserContext;
  guard: UrlGuard;
  events: SessionEvents;
  nextTabId: () => string;
  viewport: () => { width: number; height: number };
  /** With a proxy the server address of a response is the proxy's, so it cannot be checked. */
  proxied: boolean;
  log: Logger;
}

/** The tabs of one running browser context: ids, the active tab, popups, dialogs, crashes and the navigation guard. */
export class BrowserSession {
  readonly tabs: Tab[] = [];
  active: Tab | null = null;
  private adopting = new WeakMap<Page, Promise<Tab>>();
  private pending = new Set<Promise<Tab>>();
  private ownPages = 0;

  constructor(private opts: SessionOptions) {}

  async init(): Promise<void> {
    this.opts.context.on('page', (page) => {
      void this.adopt(page, this.ownPages > 0 ? 'own' : 'popup').catch((err) => this.opts.log.warn('could not adopt a new tab', errorMessage(err)));
    });
    for (const page of this.opts.context.pages()) await this.adopt(page, 'existing');
    const first = this.tabs[0];
    if (first) this.activate(first);
    else await this.openTab();
  }

  get(id: string): Tab | undefined {
    return this.tabs.find((t) => t.id === id);
  }

  async tabInfos(): Promise<TabInfo[]> {
    return this.tabs.map((t) => ({ id: t.id, title: t.title, url: t.page.url(), active: t === this.active }));
  }

  /** The tab the agent acts on; replaces a crashed tab and opens one when none is left. */
  async usableTab(): Promise<Tab> {
    const tab = this.active;
    if (tab && !tab.crashed && !tab.page.isClosed()) return tab;
    if (tab?.crashed) {
      const lastUrl = tab.page.url();
      const fresh = await this.openTab();
      await tab.page.close().catch(() => undefined);
      if (/^https?:/i.test(lastUrl) && !(await this.opts.guard.check(lastUrl))) {
        await fresh.page.goto(lastUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined);
      }
      this.opts.events.notice(`The tab crashed and was reopened${/^https?:/i.test(lastUrl) ? ` at ${lastUrl}` : ''}.`);
      return fresh;
    }
    const recent = [...this.tabs].sort((a, b) => b.lastActive - a.lastActive)[0];
    if (recent) {
      this.activate(recent);
      return recent;
    }
    return this.openTab();
  }

  /** Open a tab we asked for (not a popup) and make it active. */
  async openTab(): Promise<Tab> {
    this.ownPages++;
    let page: Page;
    try {
      page = await this.opts.context.newPage();
    } finally {
      this.ownPages--;
    }
    const tab = await this.adopt(page, 'own');
    this.activate(tab);
    return tab;
  }

  activate(tab: Tab): void {
    const changed = this.active !== tab;
    this.active = tab;
    tab.lastActive = Date.now();
    void tab.page.bringToFront().catch(() => undefined);
    if (changed) this.opts.events.activated(tab);
    this.opts.events.changed();
  }

  async closeTab(tab: Tab): Promise<void> {
    await tab.page.close().catch(() => undefined);
    this.forget(tab);
  }

  private forget(tab: Tab): void {
    const i = this.tabs.indexOf(tab);
    if (i < 0) return;
    this.tabs.splice(i, 1);
    void tab.cdp?.detach().catch(() => undefined);
    if (this.active === tab) {
      this.active = null;
      const next = [...this.tabs].sort((a, b) => b.lastActive - a.lastActive)[0];
      if (next) this.activate(next);
    }
    this.opts.events.changed();
  }

  private adopt(page: Page, kind: 'own' | 'popup' | 'existing'): Promise<Tab> {
    let pending = this.adopting.get(page);
    if (!pending) {
      const created = this.createTab(page, kind);
      pending = created;
      this.adopting.set(page, created);
      this.pending.add(created);
      void created.catch(() => undefined).finally(() => this.pending.delete(created));
    }
    return pending;
  }

  /** Resolves once every tab that is being opened right now has been set up. */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }

  private async createTab(page: Page, kind: 'own' | 'popup' | 'existing'): Promise<Tab> {
    const tab: Tab = {
      id: this.opts.nextTabId(),
      page,
      cdp: null,
      activity: new PageActivity(page),
      lastActive: kind === 'existing' ? 0 : Date.now(),
      title: '',
      crashed: false,
      verified: Promise.resolve(),
    };
    this.tabs.push(tab);
    this.listen(tab);
    const want = this.opts.viewport();
    const size = page.viewportSize();
    if (!size || size.width !== want.width || size.height !== want.height) await page.setViewportSize(want).catch(() => undefined);
    try {
      tab.cdp = await this.opts.context.newCDPSession(page);
      await this.opts.guard.attachFetchGuard(tab.cdp, (url, reason, mainFrame) => {
        if (mainFrame) this.opts.events.notice(`Blocked opening ${truncate(url, 150)}: ${reason}.`);
        else this.opts.log.debug(`blocked a frame from loading ${url}: ${reason}`);
      });
    } catch (err) {
      this.opts.log.warn('request guard unavailable for a tab; falling back to checks after navigation', errorMessage(err));
    }
    tab.title = await page.title().catch(() => '');
    this.verify(tab);
    if (kind === 'popup') {
      this.activate(tab);
      this.opts.events.notice(`A new tab opened (${tab.id}${page.url() !== 'about:blank' ? `: ${truncate(page.url(), 150)}` : ''}); it is now the active tab.`);
    }
    if (kind !== 'existing') this.enforceTabLimit();
    this.opts.events.changed();
    return tab;
  }

  private enforceTabLimit(): void {
    while (this.tabs.length > MAX_TABS) {
      const oldest = this.tabs.filter((t) => t !== this.active).sort((a, b) => a.lastActive - b.lastActive)[0];
      if (!oldest) return;
      this.opts.events.notice(`Closed the oldest tab (${oldest.id}) to keep at most ${MAX_TABS} tabs open.`);
      void this.closeTab(oldest);
      this.forget(oldest);
    }
  }

  private listen(tab: Tab): void {
    const { page } = tab;
    const refreshTitle = () => {
      void page
        .title()
        .then((t) => {
          if (t !== tab.title) {
            tab.title = t;
            this.opts.events.changed();
          }
        })
        .catch(() => undefined);
    };
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      this.verify(tab);
      this.opts.events.dirty();
      this.opts.events.changed();
      refreshTitle();
    });
    page.on('domcontentloaded', refreshTitle);
    page.on('load', refreshTitle);
    page.on('response', (res) => {
      if (this.opts.proxied) return;
      let isMain = false;
      try {
        isMain = res.request().isNavigationRequest() && res.frame() === page.mainFrame();
      } catch {
        isMain = false;
      }
      if (!isMain) return;
      const url = res.url();
      tab.verified = tab.verified.then(async () => {
        const addr = await res.serverAddr().catch(() => null);
        let host = '';
        try {
          host = new URL(url).hostname;
        } catch {
          return;
        }
        if (addr && isPrivateAddress(addr.ipAddress) && !this.opts.guard.isAllowedHost(host)) {
          await this.blank(tab, url, `${host} resolved to the private address ${addr.ipAddress}`);
        }
      }).catch(() => undefined);
    });
    page.on('dialog', (dialog) => void this.answerDialog(dialog));
    page.on('download', (download) => this.opts.events.download(download));
    page.on('crash', () => {
      tab.crashed = true;
      this.opts.events.notice(`The page in ${tab.id} crashed.`);
    });
    page.on('close', () => this.forget(tab));
  }

  private async answerDialog(dialog: Dialog): Promise<void> {
    const type = dialog.type();
    const message = truncate(dialog.message().replace(/\s+/g, ' ').trim(), 300);
    try {
      await (type === 'prompt' ? dialog.accept(dialog.defaultValue()) : dialog.accept());
    } catch {
      /* the dialog may already be gone */
    }
    this.opts.events.notice(
      type === 'beforeunload'
        ? 'The page asked to confirm leaving; it was confirmed automatically.'
        : `A ${type} dialog said "${message}"; it was accepted automatically.`,
    );
  }

  /** Re-check the main frame's URL after every navigation (covers anything the request guard could not see). */
  private verify(tab: Tab): void {
    tab.verified = tab.verified
      .then(async () => {
        const url = tab.page.url();
        const reason = await this.opts.guard.check(url);
        if (reason) await this.blank(tab, url, reason);
      })
      .catch(() => undefined);
  }

  private async blank(tab: Tab, url: string, reason: string): Promise<void> {
    await tab.page.goto('about:blank').catch(() => undefined);
    this.opts.events.notice(`Blocked ${truncate(url, 150)}: ${reason}. The tab was cleared.`);
  }
}
