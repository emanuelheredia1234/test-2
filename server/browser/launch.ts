import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';

/** Where Playwright-style browser bundles are commonly installed. */
function bundleRoots(): string[] {
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, '/opt/pw-browsers', path.join(os.homedir(), '.cache', 'ms-playwright')];
  return roots.filter((r): r is string => typeof r === 'string' && r.trim() !== '' && r !== '0');
}

function isExecutable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome` style installs, newest revision first. */
function scanBundles(): string[] {
  const found: { rev: number; file: string }[] = [];
  for (const root of bundleRoots()) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const dir of entries) {
      const m = /^chromium-(\d+)$/.exec(dir);
      if (!m) continue;
      let subdirs: string[];
      try {
        subdirs = readdirSync(path.join(root, dir));
      } catch {
        continue;
      }
      for (const sub of subdirs) {
        if (!sub.startsWith('chrome-linux')) continue;
        const file = path.join(root, dir, sub, 'chrome');
        if (isExecutable(file)) found.push({ rev: Number(m[1]), file });
      }
    }
    const plain = path.join(root, 'chromium', 'chrome');
    if (isExecutable(plain)) found.push({ rev: -1, file: plain });
  }
  return found.sort((a, b) => b.rev - a.rev).map((f) => f.file);
}

function onPath(names: string[]): string | null {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const file = path.join(dir, name);
      if (isExecutable(file)) return file;
    }
  }
  return null;
}

/** Places a system Chromium is commonly installed outside PATH (the last ones are Nix profile locations). */
function wellKnownLocations(): string[] {
  return [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/snap/bin/chromium',
    path.join(os.homedir(), '.nix-profile', 'bin', 'chromium'),
    '/nix/var/nix/profiles/default/bin/chromium',
    '/run/current-system/sw/bin/chromium',
  ];
}

const compareVersions = (a: string, b: string): number => {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
};

/**
 * Chromium packages in a Nix store (`<hash>-chromium-<version>/bin/chromium`), newest version first. A published
 * Replit app has the package from `[nix] packages` in its store even when the executable is not on PATH. The
 * wrapped package is preferred; the bare `chromium-unwrapped` binary is the last resort.
 */
export function scanNixStore(root = '/nix/store'): string[] {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  const found: { version: string; rank: number; file: string }[] = [];
  for (const dir of entries) {
    const wrapped = /^[a-z0-9]+-(?:ungoogled-)?chromium-(\d+(?:\.\d+)+)$/.exec(dir);
    if (wrapped) {
      const file = path.join(root, dir, 'bin', 'chromium');
      if (isExecutable(file)) found.push({ version: wrapped[1] ?? '0', rank: 2, file });
      continue;
    }
    const chrome = /^[a-z0-9]+-google-chrome-(\d+(?:\.\d+)+)$/.exec(dir);
    if (chrome) {
      const file = path.join(root, dir, 'bin', 'google-chrome-stable');
      if (isExecutable(file)) found.push({ version: chrome[1] ?? '0', rank: 1, file });
      continue;
    }
    const bare = /^[a-z0-9]+-chromium-unwrapped-(\d+(?:\.\d+)+)$/.exec(dir);
    if (bare) {
      const file = path.join(root, dir, 'libexec', 'chromium', 'chromium');
      if (isExecutable(file)) found.push({ version: bare[1] ?? '0', rank: 0, file });
    }
  }
  return found.sort((a, b) => b.rank - a.rank || compareVersions(b.version, a.version)).map((f) => f.file);
}

export interface ChromiumLookup {
  path: string | null;
  /** Human-readable reason when nothing usable was found. */
  error: string | null;
  /** Set when a browser was found although the configured path was wrong (worth a log line). */
  note?: string;
  /** CHROMIUM_PATH asks for the browser that ships with the app (see portable.ts). */
  bundled?: boolean;
}

function detectChromium(): string | null {
  const bundled = scanBundles()[0];
  if (bundled) return bundled;
  const system = onPath(['chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome']);
  if (system) return system;
  const known = wellKnownLocations().find(isExecutable);
  if (known) return known;
  const nix = scanNixStore()[0];
  if (nix) return nix;
  try {
    const registry = chromium.executablePath();
    if (registry && existsSync(registry) && isExecutable(registry)) return registry;
  } catch {
    /* registry lookup is best effort */
  }
  return null;
}

/**
 * Resolve the Chromium executable: the configured path, bundled installs, PATH, common system locations, the Nix
 * store, then Playwright's registry.
 *
 * With `fallback`, a configured path that does not exist here is not fatal: the search runs anyway. Hosts that share
 * one environment between a workspace and a published app (Replit) can hand the app a path that only exists in one.
 */
export function findChromium(configured: string | null, opts: { fallback?: boolean } = {}): ChromiumLookup {
  if (configured === 'bundled') return { path: null, error: null, bundled: true };
  if (configured) {
    if (isExecutable(configured)) return { path: configured, error: null };
    const wrong = `CHROMIUM_PATH points to ${configured}, which is not an executable file`;
    if (!opts.fallback) return { path: null, error: `${wrong}.` };
    const found = detectChromium();
    if (found) return { path: found, error: null, note: `${wrong} here; using ${found} instead. Remove or correct CHROMIUM_PATH.` };
    return { path: null, error: `${wrong}, and no other Chromium was found. Install Chromium (on Replit add the "chromium" Nix package) or correct CHROMIUM_PATH.` };
  }
  const found = detectChromium();
  if (found) return { path: found, error: null };
  return {
    path: null,
    error:
      'No Chromium browser was found. Install Chromium (on Replit add the "chromium" Nix package), ' +
      'set CHROMIUM_PATH to its executable, or set a remote browser (CDP URL) in Settings.',
  };
}

/** Where the search looked, for the server log when no browser is found (names and paths only, no secrets). */
export function describeBrowserSearch(): string {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  let store: string[] = [];
  try {
    store = readdirSync('/nix/store').filter((d) => /chrom/i.test(d)).slice(0, 20);
  } catch {
    /* no Nix store on this machine */
  }
  const parts = [
    `PATH (${dirs.length} entries): ${dirs.join(':') || '(empty)'}`,
    `browser bundle folders: ${bundleRoots().filter((r) => existsSync(r)).join(', ') || 'none'}`,
    `Nix store entries naming a browser: ${store.join(', ') || 'none'}`,
    `workspace tools folder /repl/tools/bin: ${existsSync('/repl/tools/bin') ? 'present' : 'absent'}`,
  ];
  return parts.join(' | ');
}

export interface ProxyConfig {
  server: string;
  bypass?: string;
  username?: string;
  password?: string;
}

/** Chromium proxy-bypass entry for one NO_PROXY item, or null when Chromium cannot express it. */
function bypassEntry(raw: string): string | null {
  const item = raw.trim();
  if (!item || item === '*') return null;
  const [addr, bits] = item.split('/');
  if (addr && net.isIPv6(addr)) {
    if (addr === '::' && (!bits || bits === '0')) return null;
    return bits ? `[${addr}]/${bits}` : `[${addr}]`;
  }
  return item;
}

/** Proxy settings from HTTPS_PROXY / https_proxy and NO_PROXY / no_proxy (null when no proxy is set). */
export function proxyFromEnv(env: NodeJS.ProcessEnv = process.env): ProxyConfig | null {
  const raw = (env.HTTPS_PROXY ?? env.https_proxy ?? '').trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    return null;
  }
  const config: ProxyConfig = { server: `${url.protocol}//${url.host}` };
  if (url.username) config.username = decodeURIComponent(url.username);
  if (url.password) config.password = decodeURIComponent(url.password);
  const bypass = (env.NO_PROXY ?? env.no_proxy ?? '')
    .split(',')
    .map(bypassEntry)
    .filter((e): e is string => e !== null);
  // The app's own origin and local test servers live on loopback, which a proxy cannot reach.
  for (const loopback of ['localhost', '127.0.0.1', '[::1]']) if (!bypass.includes(loopback)) bypass.push(loopback);
  config.bypass = bypass.join(',');
  return config;
}

export interface LaunchedBrowser {
  context: BrowserContext;
  /** Only set for remote (CDP) connections; local persistent contexts own their browser. */
  browser: Browser | null;
  mode: 'local' | 'remote';
}

export interface LocalLaunchOptions {
  executablePath: string;
  /** Extra environment and flags, for the bundled browser. */
  extraEnv?: Record<string, string>;
  extraArgs?: string[];
  profileDir: string;
  headless: boolean;
  viewport: { width: number; height: number };
  proxy: ProxyConfig | null;
}

/** Variables that hold the app's secrets: never handed to the browser, which renders untrusted pages. */
const SECRET_ENV = /SECRET|PASSWORD|PASSWD|TOKEN|API_?KEY|CREDENTIAL|PRIVATE_?KEY|^DATABASE_URL$|^REPLIT_DB_URL$|^PG/i;

/** The process environment minus every secret-looking variable (the browser runs without its sandbox). */
export function browserEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !SECRET_ENV.test(name)) out[name] = value;
  }
  return out;
}

export async function launchLocal(opts: LocalLaunchOptions): Promise<LaunchedBrowser> {
  const { width, height } = opts.viewport;
  const context = await chromium.launchPersistentContext(opts.profileDir, {
    executablePath: opts.executablePath,
    headless: opts.headless,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--window-size=${width},${height}`,
      // "Sign in with Google" and similar buttons otherwise use FedCM, a sign-in dialog drawn by the browser
      // itself, which a headless browser cannot show: the click would do nothing. Without the API, sites fall
      // back to their ordinary sign-in popup, which opens as a tab the owner can see and use.
      '--disable-blink-features=FedCm',
      ...(opts.extraArgs ?? []),
    ],
    env: { ...browserEnv(), ...(opts.extraEnv ?? {}) },
    viewport: { width, height },
    deviceScaleFactor: 1,
    acceptDownloads: true,
    // The app shuts the browser down itself (after backing up the login state).
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    timeout: 60_000,
    ...(opts.proxy ? { proxy: opts.proxy } : {}),
  });
  return { context, browser: null, mode: 'local' };
}

/** Scheme, host and port of a URL: remote-browser addresses often carry an access token in the path or query. */
export function redactEndpoint(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return 'the configured address';
  }
}

/** The same text with every URL in it cut down to its scheme, host and port. */
export function redactUrls(text: string): string {
  return text.replace(/\b(?:wss?|https?):\/\/[^\s"'<>]+/gi, (url) => redactEndpoint(url));
}

export async function connectRemote(cdpUrl: string, viewport: { width: number; height: number }): Promise<LaunchedBrowser> {
  const browser = await chromium.connectOverCDP(cdpUrl, { timeout: 30_000 });
  const context = browser.contexts()[0] ?? (await browser.newContext({ viewport, deviceScaleFactor: 1 }));
  return { context, browser, mode: 'remote' };
}
