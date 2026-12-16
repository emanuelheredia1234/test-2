import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type ConsoleMessage, type Locator, type Page, type Response } from 'playwright-core';
import { expect } from 'vitest';
import { CHROMIUM_PATH, waitFor, type E2E } from './harness';

/**
 * The owner's own browser for the dashboard suites (dashboard*.test.ts): the REAL built dashboard served by the real
 * runtime (Config.webDir), driven in a separate Chromium with a phone (390×844) or desktop (1280×800) viewport.
 *
 *   const web = await buildDashboard();                     // once per file; RM_WEB_DIST reuses an existing build
 *   h = await startE2E({ config: { webDir: web.dir } });
 *   const owner = await OwnerBrowser.launch(h);
 *   const s = await owner.open(PHONE);                       // a Screen: page + watch of everything that goes wrong
 *   s.allow(401, '/api/auth/setup');                         // an error response the scenario intends
 *   await s.check('01-wizard');                              // no errors/failed calls/bad text/side-scroll + screenshot
 *
 * A Screen records, from the moment it opens: uncaught page errors, console errors and warnings, failed same-origin
 * requests (any 4xx/5xx not allowed with allow(), and network failures other than cancellations), JSON answers of the
 * API that do not parse, and Content-Security-Policy violations (they arrive as console errors).
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true } as const;
export const DESKTOP = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 } as const;
export type Device = typeof PHONE | typeof DESKTOP;

/** Where the suites put their screenshots (looked at by a person after the run). */
export const SHOTS_DIR = process.env.RM_SHOTS_DIR ?? path.join(os.tmpdir(), 'rainmaker-dashboard-shots');

/** Builds the dashboard into a temporary folder (or uses RM_WEB_DIST), like web/dev/dashboard.e2e.test.mjs does. */
export function buildDashboard(): { dir: string; cleanup(): void } {
  const given = process.env.RM_WEB_DIST;
  if (given) {
    if (!existsSync(path.join(given, 'index.html'))) throw new Error(`RM_WEB_DIST=${given} has no index.html`);
    return { dir: given, cleanup() {} };
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rm-e2e-web-'));
  execFileSync(process.execPath, [path.join(repoRoot, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', dir, '--emptyOutDir', '--logLevel', 'error'], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

interface Allowance {
  status: number;
  path: RegExp;
}

/** Text the owner must never see: a value the client failed to render. */
const BAD_TEXT = /\bundefined\b|\bNaN\b|\[object Object\]/;

export class Screen {
  readonly problems: string[] = [];
  private allowances: Allowance[] = [];
  private pending = new Set<Promise<void>>();

  constructor(
    readonly page: Page,
    readonly context: BrowserContext,
    private readonly origin: string,
    readonly device: Device,
  ) {
    page.on('pageerror', (e) => this.problems.push(`uncaught page error: ${e.message}`));
    page.on('console', (m) => this.onConsole(m));
    page.on('response', (r) => {
      const p = this.onResponse(r);
      this.pending.add(p);
      void p.finally(() => this.pending.delete(p));
    });
    page.on('requestfailed', (r) => {
      const failure = r.failure()?.errorText ?? '';
      // Cancellations: navigations away, aborted fetches (an AbortController), a closed event stream.
      if (/ERR_ABORTED|NS_BINDING_ABORTED|cancelled/i.test(failure)) return;
      if (this.sameOrigin(r.url())) this.problems.push(`request failed: ${r.method()} ${r.url()} (${failure})`);
    });
  }

  private sameOrigin(url: string): boolean {
    return url.startsWith(this.origin);
  }

  private allowed(status: number, url: string): boolean {
    if (!this.sameOrigin(url)) return false;
    const p = new URL(url).pathname;
    return this.allowances.some((a) => a.status === status && a.path.test(p));
  }

  private onConsole(m: ConsoleMessage): void {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    const text = m.text();
    // The browser's own line for an error response; the response itself is checked (and maybe allowed) below.
    const status = /Failed to load resource: the server responded with a status of (\d{3})/.exec(text)?.[1];
    if (status && this.allowed(Number(status), m.location().url)) return;
    if (status) return; // reported once, by onResponse, with its URL
    this.problems.push(`console.${m.type()}: ${text}${m.location().url ? ` (${m.location().url})` : ''}`);
  }

  private async onResponse(r: Response): Promise<void> {
    const url = r.url();
    if (!this.sameOrigin(url)) return;
    const status = r.status();
    if (status >= 400) {
      if (!this.allowed(status, url)) this.problems.push(`HTTP ${status} for ${r.request().method()} ${new URL(url).pathname}${new URL(url).search}`);
      return;
    }
    const type = r.headers()['content-type'] ?? '';
    if (!type.includes('application/json')) return;
    try {
      const text = await r.text();
      if (text) JSON.parse(text);
    } catch (err) {
      // The body is gone (page navigated, request superseded, body evicted): nothing the client could have parsed.
      if (/Target .* closed|has been closed|No resource with given identifier|No data found for resource/i.test(String(err))) return;
      this.problems.push(`unparseable JSON from ${new URL(url).pathname}: ${String(err)}`);
    }
  }

  /** An error answer the scenario means to provoke (status, and a path pattern of the same origin). */
  allow(status: number, pathPattern: string | RegExp): this {
    this.allowances.push({ status, path: typeof pathPattern === 'string' ? new RegExp(`^${pathPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) : pathPattern });
    return this;
  }

  /** Drops the allowances (the next part of the scenario expects no errors). */
  strict(): this {
    this.allowances = [];
    return this;
  }

  get phone(): boolean {
    return this.device.viewport.width < 500;
  }

  /** Visible text of the page. */
  text(): Promise<string> {
    return this.page.evaluate(() => document.body.innerText);
  }

  /**
   * Makes this the visible tab (the owner looks at one screen at a time; a hidden tab gets its timers throttled, so
   * toasts and polling would behave unlike on a real phone).
   */
  async front(): Promise<void> {
    await this.page.bringToFront();
  }

  /** Fails on anything recorded so far, on bad text, and (on a phone) on horizontal scrolling. */
  async verify(label: string): Promise<void> {
    expect(await this.page.evaluate(() => document.visibilityState), `${label}: the screen is the visible tab`).toBe('visible');
    await Promise.all([...this.pending]);
    const text = await this.text();
    const bad = BAD_TEXT.exec(text);
    const lines = bad ? text.split('\n').filter((l) => BAD_TEXT.test(l)).slice(0, 5) : [];
    expect(lines, `${label}: visible text shows a value the client failed to render`).toEqual([]);
    if (this.phone) {
      const widths = await this.page.evaluate(() => ({
        doc: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        view: window.innerWidth,
        wide: [...document.querySelectorAll('body *')]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.right > window.innerWidth + 1 && getComputedStyle(el).position !== 'fixed';
          })
          .slice(0, 3)
          .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)} → ${Math.round(el.getBoundingClientRect().right)}px`),
      }));
      expect({ scrolls: Math.max(widths.doc, widths.body) > widths.view, wide: widths.doc > widths.view || widths.body > widths.view ? widths.wide : [] }, `${label}: horizontal scrolling at ${widths.view}px`).toEqual({
        scrolls: false,
        wide: [],
      });
    }
    expect(this.problems.splice(0), `${label}: errors in the browser`).toEqual([]);
  }

  /** verify() and a full-page screenshot named `name` in SHOTS_DIR. */
  async check(name: string): Promise<void> {
    await this.verify(name);
    mkdirSync(SHOTS_DIR, { recursive: true });
    await this.page.screenshot({ path: path.join(SHOTS_DIR, `${name}.png`), fullPage: true, animations: 'disabled' });
  }

  /** Client-side navigation through the app's own links is preferred; goto() is a deep link (a reload). */
  async goto(route: string): Promise<void> {
    await this.front();
    await this.page.goto(route);
  }

  async close(): Promise<void> {
    await this.context.close();
  }
}

/** The owner's Chromium (separate from the agent's and from the buyer's). */
export class OwnerBrowser {
  private constructor(
    private readonly browser: Browser,
    private readonly h: E2E,
  ) {}

  static async launch(h: E2E): Promise<OwnerBrowser> {
    const browser = await chromium.launch({ executablePath: CHROMIUM_PATH, headless: true, args: ['--no-sandbox'] });
    return new OwnerBrowser(browser, h);
  }

  /** A new context (own cookie jar unless `storageState` is given) with one page. */
  async open(device: Device, opts: { storageState?: Awaited<ReturnType<BrowserContext['storageState']>> } = {}): Promise<Screen> {
    const context = await this.browser.newContext({
      ...device,
      baseURL: this.h.baseUrl,
      reducedMotion: 'reduce',
      acceptDownloads: true,
      ...(opts.storageState ? { storageState: opts.storageState } : {}),
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    return new Screen(page, context, new URL(this.h.baseUrl).origin, device);
  }

  close(): Promise<void> {
    return this.browser.close();
  }
}

/** Pixels of the live canvas: how many distinct colours a sample of it has, and a fingerprint of the picture. */
export async function canvasPicture(page: Page): Promise<{ width: number; height: number; colours: number; hash: string }> {
  return page.evaluate(() => {
    const c = document.querySelector('canvas');
    if (!c || !c.width || !c.height) return { width: 0, height: 0, colours: 0, hash: '' };
    // Read through a copy: repeated reads of the app's own canvas would make Chrome warn about it (our doing, not the app's).
    const copy = document.createElement('canvas');
    copy.width = c.width;
    copy.height = c.height;
    const cx = copy.getContext('2d', { willReadFrequently: true })!;
    cx.drawImage(c, 0, 0);
    const data = cx.getImageData(0, 0, c.width, c.height).data;
    const colours = new Set<number>();
    let h = 0;
    for (let i = 0; i < data.length; i += 4 * 53) {
      const v = (data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!;
      colours.add(v);
      h = (Math.imul(h, 31) + v) | 0;
    }
    return { width: c.width, height: c.height, colours: colours.size, hash: String(h) };
  });
}

/** Client (page) coordinates of a point of the remote viewport on the live canvas (object-fit: contain letterboxing). */
export async function canvasPoint(page: Page, vx: number, vy: number, viewport = { width: 1280, height: 800 }): Promise<{ x: number; y: number }> {
  return page.evaluate(
    ([x, y, vw, vh]) => {
      const c = document.querySelector('canvas')!;
      const r = c.getBoundingClientRect();
      const s = Math.min(r.width / c.width, r.height / c.height);
      const w = c.width * s;
      const hh = c.height * s;
      return { x: r.left + (r.width - w) / 2 + (x! / vw!) * w, y: r.top + (r.height - hh) / 2 + (y! / vh!) * hh };
    },
    [vx, vy, viewport.width, viewport.height],
  );
}

/** Waits until `locator` shows text matching `re` (polling the server-driven UI with real latency). */
export async function waitForText(locator: Locator, re: RegExp, timeout = 60_000): Promise<string> {
  let last = '';
  return waitFor(
    async () => {
      // innerText skips rows the browser has not rendered (content-visibility: auto); textContent has every row.
      const [inner, content] = await Promise.all([locator.innerText({ timeout: 5_000 }).catch(() => ''), locator.textContent({ timeout: 5_000 }).catch(() => '')]);
      last = `${inner ?? ''}\n${content ?? ''}`;
      return re.test(last) ? last : null;
    },
    { timeout, message: () => `text ${String(re)}; the element shows: ${JSON.stringify(last.slice(0, 600))}` },
  );
}
