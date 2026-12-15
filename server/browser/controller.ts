import type { LiveClientMessage } from '../../shared/api';
import type { BrowserControl, BrowserStatus, TabInfo } from '../../shared/types';
import type { Config } from '../config';
import type { CryptoBox } from '../crypto/box';
import type { Repos } from '../db/repos';
import type { EventBus } from '../events';
import type { SettingsStore } from '../settings';
import { createLogger, type Logger } from '../util/log';
import { clamp, errorMessage } from '../util/misc';
import { NoticeLog, perform, shortError, type ActEnv } from './act';
import { ControlGate } from './control';
import { clickAction, hoverAction, selectAction, typeAction, uploadAction } from './element-actions';
import { UrlGuard } from './guard';
import { LiveView } from './live';
import type { SnapshotRefs } from './observe';
import { historyAction, navigateAction, pressAction, scrollAction } from './page-actions';
import { captureJpeg } from './screencast';
import { BrowserRuntime } from './runtime';
import { SecretList, scrubSecrets } from './secrets';
import { buildSnapshot, readTabText, unavailableSnapshot } from './snapshot';
import { StatusBroadcaster } from './status';
import { closeTabAction, navMessage, newTabAction, switchTabAction, tabMessage, waitAction } from './tab-actions';
import type { ActionResult, BrowserController, ClickTarget, LiveViewer, PageSnapshot, ScrollOptions, TypeOptions, UploadFile } from './types';
import { applyViewerInput } from './viewer-input';

export interface BrowserControllerOptions {
  config: Config;
  repos: Repos;
  box: CryptoBox;
  settings: SettingsStore;
  bus: EventBus;
  /** Hosts that may be opened even though they are private: the app's own origin, test servers. */
  allowHosts?: () => string[];
  log?: Logger;
  /** TEST ONLY: shorter automatic hand-back of a human hold (defaults: release after 10 min idle, checked every 30 s). */
  controlTiming?: { idleReleaseMs?: number; checkMs?: number };
}

const BACKUP_EVERY_MS = 3 * 60_000;
const CONTROL_CHECK_MS = 30_000;
const LIVE_QUALITY_DEFAULT = 60;

export function createBrowserController(opts: BrowserControllerOptions): BrowserController {
  return new CloudBrowser(opts);
}

class CloudBrowser implements BrowserController {
  private log: Logger;
  private guard: UrlGuard;
  private runtime: BrowserRuntime;
  private live: LiveView;
  private broadcaster: StatusBroadcaster;
  private gate: ControlGate;
  private notices = new NoticeLog();
  private refs: SnapshotRefs | null = null;
  /** Vault secrets typed in this process (type with secret=true): kept out of snapshots and page reads. */
  private secrets = new SecretList();

  constructor(private opts: BrowserControllerOptions) {
    this.log = opts.log ?? createLogger('browser');
    this.gate = new ControlGate(opts.controlTiming?.idleReleaseMs);
    this.guard = new UrlGuard({
      allowHosts: () => opts.allowHosts?.() ?? [],
      blockedDomains: async () => (await opts.settings.get()).blockedDomains,
      log: this.log.child('guard'),
    });
    this.live = new LiveView(() => this.runtime.session?.active ?? null, () => this.runtime.viewport, this.log);
    this.broadcaster = new StatusBroadcaster(() => this.status(), () => this.live.viewers, opts.bus, this.log);
    this.runtime = new BrowserRuntime({
      config: opts.config,
      repos: opts.repos,
      box: opts.box,
      settings: opts.settings,
      guard: this.guard,
      log: this.log,
      hooks: {
        notice: (text) => this.notices.push(text),
        changed: () => this.broadcaster.changed(),
        activated: () => void this.live.show(),
        started: () => void this.live.show(),
        ended: () => this.dropBrowserState(),
        viewportChanged: () => {
          void this.live.restart();
          this.broadcaster.changed();
        },
      },
    });
    setInterval(() => {
      if (this.runtime.dirty && this.runtime.running) void this.runtime.saveState();
    }, BACKUP_EVERY_MS).unref();
    setInterval(() => {
      if (this.gate.shouldRelease(this.live.viewers.size)) {
        this.log.info('the owner left the browser idle; handing control back to the agent');
        this.setControl('agent');
      }
    }, opts.controlTiming?.checkMs ?? CONTROL_CHECK_MS).unref();
  }

  // ── lifecycle

  ensureStarted(): Promise<void> {
    return this.runtime.ensureStarted();
  }
  stop(): Promise<void> {
    return this.runtime.stop();
  }
  restart(): Promise<void> {
    return this.runtime.restart();
  }
  saveState(): Promise<void> {
    return this.runtime.saveState();
  }
  clearState(): Promise<void> {
    return this.runtime.clearState();
  }

  status(): BrowserStatus {
    const { session, viewport, lastError, stateSavedAt } = this.runtime;
    const active = session?.active ?? null;
    const tabs: TabInfo[] = session ? session.tabs.map((t) => ({ id: t.id, title: t.title, url: t.page.url(), active: t === active })) : [];
    return {
      running: !!session,
      mode: this.runtime.mode,
      control: this.gate.control,
      url: active ? active.page.url() : null,
      title: active ? active.title : null,
      tabs,
      viewport: { ...viewport },
      viewers: this.live.viewers.size,
      lastError,
      stateSavedAt,
    };
  }

  private async dropBrowserState(): Promise<void> {
    const refs = this.refs;
    this.refs = null;
    if (refs) for (const f of refs.frames) void f.handle.dispose().catch(() => undefined);
    await this.live.stop();
  }

  private unavailable(): string {
    return `The browser is not available: ${this.runtime.lastError ?? 'it could not be started'}`;
  }

  // ── observation

  async observe(opts: { screenshot?: boolean; maxElements?: number } = {}): Promise<PageSnapshot> {
    const viewport = this.runtime.viewport;
    try {
      await this.ensureStarted();
      const session = this.runtime.session;
      if (!session) return unavailableSnapshot(viewport, this.runtime.lastError ?? 'it could not be started', this.notices.drain());
      const tab = await session.usableTab();
      await tab.verified;
      const blocked = (await this.opts.settings.get()).blockedDomains;
      const previous = this.refs;
      const { snapshot, refs } = await buildSnapshot({
        session,
        tab,
        guard: this.guard,
        blocked,
        viewport: this.runtime.viewport,
        screenshot: opts.screenshot !== false,
        maxElements: opts.maxElements,
        notices: this.notices.drain(),
        secrets: this.secrets.list(),
      });
      this.refs = refs;
      if (previous) for (const f of previous.frames) void f.handle.dispose().catch(() => undefined);
      return snapshot;
    } catch (err) {
      this.log.warn('observe failed', errorMessage(err));
      return unavailableSnapshot(viewport, `the page could not be read (${shortError(err)}); try again or reload`, this.notices.drain());
    }
  }

  async readPage(opts: { offset?: number; maxChars?: number } = {}): Promise<{ url: string; title: string; text: string; totalChars: number }> {
    try {
      await this.ensureStarted();
      const session = this.runtime.session;
      if (!session) return { url: '', title: '', text: `${this.unavailable()}.`, totalChars: 0 };
      const tab = await session.usableTab();
      await tab.verified;
      const blocked = (await this.opts.settings.get()).blockedDomains;
      const full = scrubSecrets(await readTabText(tab, this.guard, blocked), this.secrets.list());
      const offset = clamp(Math.round(opts.offset ?? 0), 0, full.length);
      const max = clamp(Math.round(opts.maxChars ?? 12_000), 200, 50_000);
      return { url: tab.page.url(), title: await tab.page.title().catch(() => tab.title), text: full.slice(offset, offset + max), totalChars: full.length };
    } catch (err) {
      return { url: '', title: '', text: `Could not read the page: ${shortError(err)}.`, totalChars: 0 };
    }
  }

  async screenshot(opts: { fullPage?: boolean } = {}): Promise<{ mime: 'image/jpeg'; data: Buffer }> {
    await this.ensureStarted();
    const session = this.runtime.session;
    if (!session) throw new Error(this.unavailable());
    const tab = await session.usableTab();
    await tab.verified;
    const data = opts.fullPage
      ? await tab.page.screenshot({ type: 'jpeg', quality: 70, fullPage: true, caret: 'initial' })
      : await captureJpeg(tab, 70);
    return { mime: 'image/jpeg', data };
  }

  // ── actions

  private async act(what: string, fn: (env: ActEnv) => Promise<ActionResult>): Promise<ActionResult> {
    try {
      if (this.gate.control === 'human') {
        return { ok: false, message: 'The owner has taken control of the browser. Wait until they hand it back, then look at the page again.' };
      }
      await this.ensureStarted();
      const session = this.runtime.session;
      if (!session) return { ok: false, message: `${this.unavailable()}.` };
      const tab = await session.usableTab();
      await tab.verified;
      this.runtime.dirty = true;
      return await fn({ session, tab, refs: this.refs, viewport: this.runtime.viewport, notices: this.notices });
    } catch (err) {
      this.log.warn(`browser action "${what}" failed`, errorMessage(err));
      return { ok: false, message: `Could not ${what}: ${shortError(err)}. Look at the page again and try another way.` };
    }
  }

  private checkUrl = (url: string) => this.guard.check(url);

  navigate(url: string): Promise<ActionResult> {
    return this.act('open the page', (env) => perform(env, () => navigateAction(env, url, this.checkUrl)));
  }
  click(target: ClickTarget): Promise<ActionResult> {
    return this.act('click', (env) => perform(env, () => clickAction(env, target), { detectNoChange: true }));
  }
  type(opts: TypeOptions): Promise<ActionResult> {
    if (opts.secret) this.secrets.add(String(opts.text ?? ''));
    return this.act('type', (env) => perform(env, () => typeAction(env, opts)));
  }
  press(keys: string): Promise<ActionResult> {
    return this.act('press the key', (env) => perform(env, () => pressAction(env, keys), { detectNoChange: true }));
  }
  select(index: number, option: string): Promise<ActionResult> {
    return this.act('select the option', (env) => perform(env, () => selectAction(env, index, option)));
  }
  scroll(opts: ScrollOptions): Promise<ActionResult> {
    return this.act('scroll', (env) => perform(env, () => scrollAction(env, opts), { quietMs: 1_500 }));
  }
  hover(index: number): Promise<ActionResult> {
    return this.act('hover', (env) => perform(env, () => hoverAction(env, index), { quietMs: 1_000, detectNoChange: true }));
  }
  back(): Promise<ActionResult> {
    return this.act('go back', (env) => perform(env, () => historyAction(env, 'back')));
  }
  forward(): Promise<ActionResult> {
    return this.act('go forward', (env) => perform(env, () => historyAction(env, 'forward')));
  }
  reload(): Promise<ActionResult> {
    return this.act('reload', (env) => perform(env, () => historyAction(env, 'reload')));
  }
  upload(index: number, file: UploadFile): Promise<ActionResult> {
    return this.act('attach the file', (env) => perform(env, () => uploadAction(env, index, file)));
  }
  wait(seconds: number): Promise<ActionResult> {
    return this.act('wait', (env) => waitAction(env, seconds));
  }

  async listTabs(): Promise<TabInfo[]> {
    try {
      return this.runtime.session ? await this.runtime.session.tabInfos() : [];
    } catch {
      return [];
    }
  }

  newTab(url?: string): Promise<ActionResult> {
    return this.act('open a new tab', (env) => newTabAction(env, url, this.checkUrl));
  }
  switchTab(id: string): Promise<ActionResult> {
    return this.act('switch tabs', async ({ session }) => switchTabAction(session, id));
  }
  closeTab(id: string): Promise<ActionResult> {
    return this.act('close the tab', ({ session }) => closeTabAction(session, id));
  }

  // ── sharing with the human

  control(): BrowserControl {
    return this.gate.control;
  }

  setControl(control: BrowserControl): void {
    if (!this.gate.set(control)) return;
    if (control === 'agent') {
      this.notices.push('The owner used the browser; re-read the page.');
      void this.runtime.saveState();
    }
    this.broadcaster.changed();
  }

  waitForAgentTurn(signal?: AbortSignal): Promise<void> {
    return this.gate.wait(signal);
  }

  addViewer(viewer: LiveViewer): () => void {
    this.live.viewers.add(viewer);
    this.gate.touch();
    try {
      viewer.onStatus(this.status());
    } catch (err) {
      this.log.debug('live viewer rejected a status update', errorMessage(err));
    }
    void this.ensureStarted().then(() => this.live.show([viewer]));
    this.broadcaster.changed();
    return () => {
      if (!this.live.viewers.delete(viewer)) return;
      this.gate.touch();
      if (!this.live.watched) void this.live.stop();
      this.broadcaster.changed();
    };
  }

  async handleViewerMessage(msg: LiveClientMessage): Promise<void> {
    try {
      if (msg.type === 'control') return this.setControl(msg.control);
      if (msg.type === 'quality') return await this.live.setQuality(Number(msg.quality) || LIVE_QUALITY_DEFAULT);
      if (msg.type === 'refresh') return await this.live.sendFrame();
      if (this.gate.control !== 'human') return;
      this.gate.touch();
      const session = this.runtime.session;
      if (!session) return;
      const tab = await session.usableTab();
      this.runtime.dirty = true;
      if (msg.type === 'nav') return await navMessage(tab, msg, this.checkUrl, (text) => this.notices.push(text));
      if (msg.type === 'tab') return await tabMessage(session, msg, this.checkUrl);
      await applyViewerInput(tab.page, this.runtime.viewport, msg);
    } catch (err) {
      this.log.debug(`viewer message "${msg?.type}" failed`, errorMessage(err));
    }
  }

  onStatus(fn: (status: BrowserStatus) => void): () => void {
    this.broadcaster.listeners.add(fn);
    return () => this.broadcaster.listeners.delete(fn);
  }
}
