import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Config } from '../config';
import type { CryptoBox } from '../crypto/box';
import type { Repos } from '../db/repos';
import type { SettingsStore } from '../settings';
import type { Logger } from '../util/log';
import { errorMessage, Mutex } from '../util/misc';
import { shortError } from './act';
import { storeDownload } from './downloads';
import type { UrlGuard } from './guard';
import { connectRemote, describeBrowserSearch, findChromium, launchLocal, proxyFromEnv, redactEndpoint, redactUrls, type LaunchedBrowser } from './launch';
import { preparePortableChromium, type PortableBrowser } from './portable';
import { BrowserSession, type Tab } from './session';
import { backupState, loadBackup, markProfile, profileIsFresh, restoreState, STATE_BLOB } from './storage';

const RELAUNCH_BACKOFF_MS = 15_000;

export interface Viewport {
  width: number;
  height: number;
}

export interface RuntimeHooks {
  notice(text: string): void;
  /** Something shown in the status changed. */
  changed(): void;
  /** Another tab became the active one. */
  activated(tab: Tab): void;
  /** A browser is up and its session ready. */
  started(session: BrowserSession): void;
  /** The browser went away (stopped or lost); everything tied to it must be dropped. */
  ended(): Promise<void>;
  viewportChanged(): void;
}

export interface RuntimeOptions {
  config: Config;
  repos: Repos;
  box: CryptoBox;
  settings: SettingsStore;
  guard: UrlGuard;
  hooks: RuntimeHooks;
  log: Logger;
}

interface BrowserSettings {
  width: number;
  height: number;
  cdpUrl: string | null;
}

/**
 * Owns the running browser: launching or connecting, restoring and backing up the login state,
 * noticing a crash, stopping and wiping. Starts and stops are serialized; none of the public methods reject.
 */
export class BrowserRuntime {
  session: BrowserSession | null = null;
  lastError: string | null = null;
  stateSavedAt: string | null = null;
  viewport: Viewport = { width: 1280, height: 800 };
  /** Cookies or site storage may have changed since the last backup. */
  dirty = false;
  private launched: LaunchedBrowser | null = null;
  private runningMode: 'local' | 'remote' = 'local';
  private cdpUrl: string | null = null;
  private configuredCdpUrl: string | null;
  private starting: Promise<void> | null = null;
  private stopping = false;
  private lostUnexpectedly = false;
  private lastLaunchFailure = 0;
  private tabCounter = 0;
  private lifecycle = new Mutex();
  private saving = new Mutex();
  private profileDir: string;

  constructor(private opts: RuntimeOptions) {
    this.profileDir = path.join(opts.config.dataDir, 'browser-profile');
    this.configuredCdpUrl = opts.config.browserCdpUrl;
    void opts.repos.blobs
      .updatedAt(STATE_BLOB)
      .then((at) => {
        this.stateSavedAt = at;
      })
      .catch(() => undefined);
    void opts.settings
      .get()
      .then((s) => this.applySettings(s.browser))
      .catch(() => undefined);
    opts.settings.onChange((s) => void this.applySettings(s.browser));
  }

  get running(): boolean {
    return this.launched !== null;
  }

  /** The running browser's mode, or the one the next start would use. */
  get mode(): 'local' | 'remote' {
    if (this.session) return this.runningMode;
    return this.configuredCdpUrl ? 'remote' : 'local';
  }

  async ensureStarted(): Promise<void> {
    if (this.session) return;
    if (!this.starting) {
      this.starting = this.lifecycle
        .run(() => this.start())
        .catch((err) => this.opts.log.error('browser start failed', errorMessage(err)))
        .finally(() => {
          this.starting = null;
        });
    }
    await this.starting;
  }

  async stop(): Promise<void> {
    try {
      await this.lifecycle.run(() => this.shutdown(true));
    } catch (err) {
      this.opts.log.warn('could not stop the browser cleanly', errorMessage(err));
    }
  }

  async restart(): Promise<void> {
    await this.stop();
    this.lastLaunchFailure = 0;
    await this.ensureStarted();
  }

  async saveState(): Promise<void> {
    const launched = this.launched;
    if (!launched) return;
    await this.saving.run(async () => {
      try {
        this.stateSavedAt = await backupState(launched.context, this.opts.repos, this.opts.box);
        this.dirty = false;
        this.opts.hooks.changed();
      } catch (err) {
        this.opts.log.warn('could not back up the browser login state', errorMessage(err));
      }
    });
  }

  async clearState(): Promise<void> {
    try {
      await this.lifecycle.run(async () => {
        const launched = this.launched;
        if (launched?.mode === 'remote') await launched.context.clearCookies().catch(() => undefined);
        await this.shutdown(false);
        if (!launched || launched.mode === 'local') rmSync(this.profileDir, { recursive: true, force: true });
        await this.opts.repos.blobs.delete(STATE_BLOB);
        this.stateSavedAt = null;
        this.dirty = false;
        this.opts.hooks.notice('The owner signed the browser out of every site (cookies and site data were wiped).');
      });
    } catch (err) {
      this.lastError = `Could not clear the browser state: ${shortError(err)}`;
      this.opts.log.error(this.lastError);
    }
    this.lastLaunchFailure = 0;
    await this.ensureStarted();
  }

  private async start(): Promise<void> {
    if (this.session) return;
    if (Date.now() - this.lastLaunchFailure < RELAUNCH_BACKOFF_MS) return;
    const settings = await this.opts.settings.get().catch(() => null);
    if (settings) this.viewport = { width: settings.browser.width, height: settings.browser.height };
    const cdpUrl = settings?.browser.cdpUrl ?? this.opts.config.browserCdpUrl;
    this.configuredCdpUrl = cdpUrl;
    let launched: LaunchedBrowser | null = null;
    try {
      let fresh: boolean;
      if (cdpUrl) {
        launched = await connectRemote(cdpUrl, this.viewport);
        fresh = (await launched.context.cookies()).length === 0;
      } else {
        const fallback = this.opts.config.chromiumFallback !== false;
        const found = findChromium(this.opts.config.chromiumPath, { fallback });
        if (found.note) this.opts.log.warn(found.note);
        let executablePath = found.path;
        let portable: PortableBrowser | null = null;
        if (!executablePath && (found.bundled || fallback)) {
          // No browser on this machine (a published Replit app has none): use the one that ships with the app.
          try {
            portable = await preparePortableChromium();
            executablePath = portable.path;
            if (!found.bundled) this.opts.log.info(`no system Chromium found; using the bundled browser at ${portable.path}`);
          } catch (err) {
            this.opts.log.warn(`the bundled browser is not usable: ${errorMessage(err)}`);
          }
        }
        if (!executablePath) {
          // The dashboard shows the short reason; the server log says where the search looked.
          this.opts.log.warn(`no Chromium found. ${describeBrowserSearch()}`);
          throw new Error(found.error ?? 'No Chromium browser was found, and the bundled browser could not be started. See the server log.');
        }
        mkdirSync(this.profileDir, { recursive: true });
        fresh = profileIsFresh(this.profileDir);
        launched = await launchLocal({
          executablePath,
          ...(portable ? { extraEnv: portable.env, extraArgs: portable.args } : {}),
          profileDir: this.profileDir,
          headless: this.opts.config.browserHeadless,
          viewport: this.viewport,
          proxy: proxyFromEnv(),
        });
      }
      if (fresh) await this.restoreBackup(launched);
      if (launched.mode === 'local') markProfile(this.profileDir);
      const current = launched;
      if (current.browser) current.browser.on('disconnected', () => this.onLost(current));
      else current.context.on('close', () => this.onLost(current));
      const session = this.createSession(current);
      await session.init();
      this.launched = current;
      this.session = session;
      this.runningMode = current.mode;
      this.cdpUrl = cdpUrl;
      this.lastError = null;
      if (this.lostUnexpectedly) {
        this.opts.hooks.notice('The browser had stopped unexpectedly and was restarted; earlier tabs are gone, so reopen the page you need.');
        this.lostUnexpectedly = false;
      }
      this.stateSavedAt = await this.opts.repos.blobs.updatedAt(STATE_BLOB).catch(() => this.stateSavedAt);
      this.opts.hooks.started(session);
      this.opts.log.info(`browser started (${current.mode})`);
    } catch (err) {
      this.lastLaunchFailure = Date.now();
      this.lastError = cdpUrl
        ? `Could not connect to the remote browser at ${redactEndpoint(cdpUrl)}: ${redactUrls(shortError(err))}`
        : `Could not start the browser: ${shortError(err)}`;
      this.opts.log.error(this.lastError);
      if (launched) await this.closeLaunched(launched);
    }
    this.opts.hooks.changed();
  }

  private createSession(launched: LaunchedBrowser): BrowserSession {
    const hooks = this.opts.hooks;
    return new BrowserSession({
      context: launched.context,
      guard: this.opts.guard,
      events: {
        notice: (text) => hooks.notice(text),
        changed: () => hooks.changed(),
        activated: (tab) => hooks.activated(tab),
        dirty: () => {
          this.dirty = true;
        },
        download: (download) => void storeDownload(download, this.opts.repos).then((msg) => hooks.notice(msg)),
      },
      nextTabId: () => `tab${++this.tabCounter}`,
      viewport: () => this.viewport,
      proxied: launched.mode === 'local' && proxyFromEnv() !== null,
      log: this.opts.log.child('tabs'),
    });
  }

  private async restoreBackup(launched: LaunchedBrowser): Promise<void> {
    try {
      const backup = await loadBackup(this.opts.repos, this.opts.box);
      if (!backup) return;
      const restored = await restoreState(launched.context, backup);
      this.opts.log.info(`restored the browser login state (${restored.cookies} cookies, ${restored.origins} sites with local storage)`);
    } catch (err) {
      this.opts.log.warn('could not restore the saved browser login state', errorMessage(err));
    }
  }

  private onLost(launched: LaunchedBrowser): void {
    if (this.launched !== launched || this.stopping) return;
    this.opts.log.warn('the browser closed unexpectedly');
    this.launched = null;
    this.session = null;
    this.lostUnexpectedly = true;
    this.lastError = 'The browser closed unexpectedly; it restarts on next use.';
    void this.opts.hooks.ended().catch(() => undefined);
    this.opts.hooks.changed();
  }

  private async closeLaunched(launched: LaunchedBrowser): Promise<void> {
    try {
      if (launched.browser) await launched.browser.close();
      else await launched.context.close();
    } catch (err) {
      this.opts.log.debug('error while closing the browser', errorMessage(err));
    }
  }

  private async shutdown(save: boolean): Promise<void> {
    const launched = this.launched;
    if (!launched) return;
    if (save) await this.saveState();
    this.stopping = true;
    try {
      this.session = null;
      this.launched = null;
      await this.opts.hooks.ended().catch(() => undefined);
      await this.closeLaunched(launched);
    } finally {
      this.stopping = false;
    }
    this.opts.hooks.changed();
  }

  private async applySettings(browser: BrowserSettings): Promise<void> {
    try {
      this.configuredCdpUrl = browser.cdpUrl ?? this.opts.config.browserCdpUrl;
      const vp = { width: browser.width, height: browser.height };
      if (vp.width !== this.viewport.width || vp.height !== this.viewport.height) {
        this.viewport = vp;
        for (const tab of this.session?.tabs ?? []) await tab.page.setViewportSize(vp).catch(() => undefined);
        this.opts.hooks.viewportChanged();
      }
      if (this.session && this.configuredCdpUrl !== this.cdpUrl) {
        this.opts.log.info('the remote browser setting changed; restarting the browser');
        await this.restart();
      }
    } catch (err) {
      this.opts.log.warn('could not apply new browser settings', errorMessage(err));
    }
  }
}
