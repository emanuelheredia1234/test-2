/**
 * END-TO-END HARNESS: boots the REAL Rainmaker (createRuntime: HTTP server, supervisor + step loop, cloud browser on real
 * Chromium, marketing/ingest/research services, a real database) with exactly one substitution, the model vendors,
 * which are replaced by a ScriptedProvider (see ./scripted-provider.ts). Local fixture sites (./fixtures) stand in
 * for the owner's website and for third-party sites; only their host (127.0.0.1) is exempted from the private-address
 * guards, through the test-only RuntimeOptions.testing hooks.
 *
 * Usage
 *   import { CHROMIUM_AVAILABLE, startE2E, type E2E } from './harness';
 *   describe.skipIf(!CHROMIUM_AVAILABLE)('my story', () => {
 *     let h: E2E;
 *     beforeAll(async () => { h = await startE2E(); });          // free port, scratch DB, temp data dir
 *     afterAll(async () => { await h?.stop(); });                   // leaves no process behind
 *     it('...', async () => {
 *       h.llm.step('open the site', [{ name: 'navigate', args: { url: h.sites.social.url('/') } }], { match: (v) => v.runKind === 'task' });
 *       await h.setup('a strong password');                         // first run: reads the setup code from the log
 *       await h.api.put('/api/providers/anthropic/key', { apiKey: 'sk-test-1' });
 *       const events = await h.events();                            // SSE collector: events.waitFor((e) => e.type === 'step')
 *       const live = await h.live();                                // /ws/live: live.frames, live.statuses, live.send({type:'refresh'})
 *       const ctx = await h.visitor();                              // a buyer's own Playwright context (desktop UA)
 *       await h.waitForApi<Task[], Task>('/api/tasks', (ts) => ts.find((t) => t.status === 'done'), { timeout: 120_000 });
 *     });
 *   });
 *
 * - Database: a scratch database on the PostgreSQL server named by TEST_DATABASE_URL, else in-memory PGlite (kept open
 *   across restart()). `h.dbText()` dumps every row as text (for "this secret is not stored in clear" checks).
 * - The agent starts switched off (agentAutostart false); `h.api.post('/api/agent/enable')` turns it on. Settings start
 *   with idleSeconds 0 (pass `settings` to change); supervisor clock/timing through `supervisor`.
 * - `h.llm.calls` holds every model request; `h.llm.unscripted` the ones no handler answered; `h.llm.scriptErrors` the
 *   handlers that threw (h.waitFor fails fast on those).
 * - `h.logs` holds every server log line (the logger writes to the console, which is captured; set E2E_LOG=1 to also
 *   print them). `h.setupCode()` reads the first-run code from them, as an operator reads the server log.
 * - `h.restart({ wipeDataDir: true })` stops the runtime and boots a new one on the same database and port (a redeploy
 *   on a fresh disk). SSE/WS clients must be reopened afterwards.
 * - `h.crashRestart()` is a kill -9 of the server and a reboot on the same database and disk (no clean shutdown, the
 *   agent's Chromium killed); `h.browserPid()` finds the agent's Chromium process. `browserControl` shortens the
 *   automatic hand-back of a human hold on the browser.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import WebSocket from 'ws';
import { CSRF_HEADER, CSRF_VALUE, type LiveClientMessage, type LiveServerMessage } from '../../shared/api';
import type { AgentEvent, AppSettings, AuthState, BrowserStatus } from '../../shared/types';
import type { Config } from '../../server/config';
import { openDb, type Db } from '../../server/db';
import { createRuntime, type Runtime, type RuntimeTestHooks } from '../../server/runtime';
import { createScratchDatabase } from '../helpers';
import { businessSite } from './fixtures/business';
import { startSite, type RunningSite } from './fixtures/server';
import { socialSite, type SocialSite } from './fixtures/social';
import { ScriptedProvider, type ScriptedProviderOptions } from './scripted-provider';

export const CHROMIUM_PATH = '/opt/pw-browsers/chromium';
export const CHROMIUM_AVAILABLE = existsSync(CHROMIUM_PATH);
/** A real desktop browser's user agent (headless Chromium's default one is, correctly, counted as a bot). */
export const DESKTOP_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface E2EOptions {
  /** A prepared provider, or options for a new one (default: an Anthropic stand-in). */
  llm?: ScriptedProvider | ScriptedProviderOptions;
  /** Owner settings stored before boot (deep-merged; default { idleSeconds: 0 }). */
  settings?: Partial<AppSettings> & Record<string, unknown>;
  /** Supervisor clock and timing overrides. */
  supervisor?: RuntimeTestHooks['supervisor'];
  /** Extra config overrides (e.g. adminPassword). */
  config?: Partial<Config>;
  /**
   * More scripted vendors next to `llm` (each must use a different `provider` id), e.g. an OpenAI stand-in to test
   * the router's fallback, or a Google one with video/deep-research capabilities. Their keys still have to be saved
   * (PUT /api/providers/:id/key) before the brain uses them.
   */
  extraProviders?: ScriptedProvider[];
  /** Shorter automatic hand-back of the browser when the owner leaves it idle (default: 10 minutes, checked every 30 s). */
  browserControl?: RuntimeTestHooks['browserControl'];
}

export interface ApiResponse<T = unknown> {
  status: number;
  headers: Headers;
  body: T;
  text: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    message: string,
  ) {
    super(message);
  }
}

/** HTTP client for the dashboard API: keeps the session cookie, sends the CSRF header and a same-origin Origin. */
export class ApiClient {
  cookie: string | null = null;

  constructor(private readonly base: () => string) {}

  async request<T = unknown>(method: string, url: string, body?: unknown, init: { headers?: Record<string, string>; form?: FormData } = {}): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = { ...init.headers };
    if (this.cookie) headers.cookie = this.cookie;
    if (method !== 'GET' && method !== 'HEAD') {
      headers[CSRF_HEADER] = CSRF_VALUE;
      headers.origin = this.base();
    }
    let payload: BodyInit | undefined;
    if (init.form) payload = init.form;
    else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(new URL(url, this.base()), { method, headers, body: payload, redirect: 'manual' });
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith('rm_session='));
    if (setCookie) {
      const value = setCookie.split(';')[0]!;
      this.cookie = value === 'rm_session=' ? null : value;
    }
    const text = await res.text();
    let parsed: unknown = text;
    if ((res.headers.get('content-type') ?? '').includes('application/json')) {
      try {
        parsed = JSON.parse(text);
      } catch {
        /* keep the text */
      }
    }
    return { status: res.status, headers: res.headers, body: parsed as T, text };
  }

  private async ok<T>(method: string, url: string, body?: unknown, init?: { form?: FormData }): Promise<T> {
    const res = await this.request<T>(method, url, body, init);
    if (res.status < 200 || res.status >= 300) throw new ApiError(res.status, res.body, `${method} ${url} → ${res.status}: ${res.text.slice(0, 500)}`);
    return res.body;
  }

  get<T = unknown>(url: string): Promise<T> {
    return this.ok<T>('GET', url);
  }
  post<T = unknown>(url: string, body?: unknown): Promise<T> {
    return this.ok<T>('POST', url, body ?? {});
  }
  put<T = unknown>(url: string, body?: unknown): Promise<T> {
    return this.ok<T>('PUT', url, body ?? {});
  }
  patch<T = unknown>(url: string, body?: unknown): Promise<T> {
    return this.ok<T>('PATCH', url, body ?? {});
  }
  del<T = unknown>(url: string): Promise<T> {
    return this.ok<T>('DELETE', url);
  }
  /** multipart upload, field "files". */
  upload<T = unknown>(url: string, files: { name: string; mime: string; data: Buffer }[]): Promise<T> {
    const form = new FormData();
    for (const f of files) form.append('files', new Blob([new Uint8Array(f.data)], { type: f.mime }), f.name);
    return this.ok<T>('POST', url, undefined, { form });
  }
}

export interface WaitOptions {
  timeout?: number;
  interval?: number;
  message?: string | (() => string);
}

/** Polls `fn` until it returns a truthy value; throws with `message` (and the last error) on timeout. */
export async function waitFor<T>(fn: () => T | Promise<T>, opts: WaitOptions = {}, abort?: () => string | null): Promise<NonNullable<T>> {
  const timeout = opts.timeout ?? 60_000;
  const interval = opts.interval ?? 200;
  const deadline = Date.now() + timeout;
  let lastError: unknown = null;
  for (;;) {
    const fatal = abort?.();
    if (fatal) throw new Error(fatal);
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
      lastError = null;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() > deadline) {
      const msg = typeof opts.message === 'function' ? opts.message() : (opts.message ?? 'condition');
      throw new Error(`waitFor timed out after ${timeout} ms: ${msg}${lastError ? ` (last error: ${String(lastError)})` : ''}`);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

/** Collects the server-sent event stream (/api/events/stream). */
export class EventCollector {
  readonly events: AgentEvent[] = [];
  private readonly ctrl = new AbortController();
  private done: Promise<void> = Promise.resolve();

  static async open(base: string, cookie: string | null): Promise<EventCollector> {
    const c = new EventCollector();
    const res = await fetch(new URL('/api/events/stream', base), { headers: cookie ? { cookie } : {}, signal: c.ctrl.signal });
    if (res.status !== 200 || !res.body) throw new Error(`event stream answered ${res.status}`);
    c.done = c.read(res.body);
    return c;
  }

  private async read(body: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of body) {
        buffer += decoder.decode(chunk, { stream: true });
        let i: number;
        while ((i = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          const data = frame
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trimStart())
            .join('\n');
          if (data) this.events.push(JSON.parse(data) as AgentEvent);
        }
      }
    } catch {
      /* closed */
    }
  }

  /** Persisted events only (ephemeral ones such as agent.status/browser/action have id 0). */
  get persisted(): AgentEvent[] {
    return this.events.filter((e) => e.id > 0);
  }

  ofType(type: string): AgentEvent[] {
    return this.events.filter((e) => e.type === type);
  }

  waitFor(predicate: (e: AgentEvent) => boolean, timeout = 60_000): Promise<AgentEvent> {
    return waitFor(() => this.events.find(predicate), { timeout, interval: 100, message: 'an SSE event matching the predicate' });
  }

  async close(): Promise<void> {
    this.ctrl.abort();
    await this.done;
  }
}

/** WebSocket client for /ws/live. */
export class LiveClient {
  readonly frames: Buffer[] = [];
  readonly statuses: BrowserStatus[] = [];
  readonly events: AgentEvent[] = [];
  readonly errors: string[] = [];
  frameCount = 0;

  private constructor(private readonly ws: WebSocket) {
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        this.frameCount++;
        this.frames.push(data);
        if (this.frames.length > 5) this.frames.shift();
        return;
      }
      const msg = JSON.parse(data.toString('utf8')) as LiveServerMessage;
      if (msg.type === 'status') this.statuses.push(msg.status);
      else if (msg.type === 'event') this.events.push(msg.event);
      else this.errors.push(msg.message);
    });
  }

  static open(base: string, cookie: string | null): Promise<LiveClient> {
    const url = new URL('/ws/live', base);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url, { headers: { ...(cookie ? { cookie } : {}), origin: base } });
    const client = new LiveClient(ws);
    return new Promise((resolve, reject) => {
      ws.once('open', () => resolve(client));
      ws.once('unexpected-response', (_req, res) => reject(new Error(`live view upgrade refused: ${res.statusCode}`)));
      ws.once('error', reject);
    });
  }

  get lastStatus(): BrowserStatus | undefined {
    return this.statuses.at(-1);
  }

  send(msg: LiveClientMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  waitForFrame(timeout = 30_000): Promise<Buffer> {
    const seen = this.frameCount;
    return waitFor(() => (this.frameCount > seen ? this.frames.at(-1) : undefined), { timeout, message: 'a live JPEG frame' });
  }

  close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
      setTimeout(() => {
        this.ws.terminate();
        resolve();
      }, 2000).unref();
    });
  }
}

export interface E2E {
  /** Origin of the app, e.g. http://localhost:43123 (= deps.publicBaseUrl()). */
  readonly baseUrl: string;
  readonly runtime: Runtime;
  readonly deps: Runtime['deps'];
  readonly llm: ScriptedProvider;
  readonly sites: { business: RunningSite; social: RunningSite<SocialSite> };
  readonly api: ApiClient;
  readonly dataDir: string;
  readonly dbKind: 'postgres' | 'pglite';
  /** Captured server log lines. */
  readonly logs: string[];
  /** The first-run setup code, read from the server log. */
  setupCode(): string;
  /** First-run setup with the logged code, then the client holds the session cookie. */
  setup(password: string): Promise<AuthState>;
  login(password: string): Promise<AuthState>;
  events(): Promise<EventCollector>;
  live(): Promise<LiveClient>;
  /** A fresh browser context for a buyer (separate Chromium, desktop user agent, no app cookie). */
  visitor(): Promise<BrowserContext>;
  waitFor<T>(fn: () => T | Promise<T>, opts?: WaitOptions): Promise<NonNullable<T>>;
  /** Polls GET `path` until `pick` returns something truthy, e.g. waitForApi<Task[], Task>('/api/tasks', (ts) => ts.find(done)). */
  waitForApi<T, R>(path: string, pick: (body: T) => R | null | undefined, opts?: WaitOptions): Promise<NonNullable<R>>;
  /** Every row of every table, as text. */
  dbText(): Promise<string>;
  restart(opts?: { wipeDataDir?: boolean }): Promise<void>;
  /**
   * A crash (kill -9 of the server) and a reboot on the same database and disk: the agent's Chromium is killed, the
   * listening socket and (PostgreSQL) the database pool go away, and nothing is shut down cleanly — no run is
   * finished, no login state saved. Make the model call the crashed run is in never answer, so it stays frozen.
   */
  crashRestart(): Promise<void>;
  /** Process id of the agent's Chromium (the browser process of its profile), or null when none is running. */
  browserPid(): number | null;
  stop(): Promise<void>;
}

/** The main Chromium process started with `--user-data-dir=<profileDir>` (helpers and renderers carry `--type=`). */
function findBrowserPid(profileDir: string): number | null {
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let args: string[];
    try {
      args = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0');
    } catch {
      continue;
    }
    if (args.includes(`--user-data-dir=${profileDir}`) && !args.some((a) => a.startsWith('--type='))) return Number(entry);
  }
  return null;
}

type ConsoleMethod = 'log' | 'info' | 'warn' | 'error' | 'debug';

function captureConsole(lines: string[]): () => void {
  const methods: ConsoleMethod[] = ['log', 'info', 'warn', 'error', 'debug'];
  const originals = methods.map((m) => console[m]);
  const echo = process.env.E2E_LOG === '1';
  methods.forEach((m) => {
    console[m] = (...args: unknown[]) => {
      const line = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? (a.stack ?? a.message) : JSON.stringify(a))).join(' ');
      lines.push(line);
      if (echo) process.stderr.write(`${line}\n`);
    };
  });
  return () => methods.forEach((m, i) => (console[m] = originals[i]!));
}

/** Boot everything. See the usage guide at the top of this file. */
export async function startE2E(opts: E2EOptions = {}): Promise<E2E> {
  const logs: string[] = [];
  const restoreConsole = captureConsole(logs);
  const cleanups: (() => Promise<void> | void)[] = [restoreConsole];
  const cleanup = async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch (err) {
        process.stderr.write(`e2e cleanup failed: ${String(err)}\n`);
      }
    }
  };

  try {
    const llm = opts.llm instanceof ScriptedProvider ? opts.llm : new ScriptedProvider(opts.llm);
    const business = await startSite(businessSite());
    cleanups.push(() => business.close());
    const social = await startSite(socialSite());
    cleanups.push(() => social.close());

    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'rainmaker-e2e-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const adminUrl = process.env.TEST_DATABASE_URL?.trim();
    const scratch = adminUrl ? await createScratchDatabase(adminUrl) : null;
    if (scratch) cleanups.push(() => scratch.drop());

    const config: Partial<Config> = {
      dataDir,
      databaseUrl: scratch?.url ?? null,
      appSecret: 'e2e-app-secret-for-tests-only',
      adminPassword: null,
      publicBaseUrl: null,
      host: '127.0.0.1',
      agentAutostart: false,
      envKeys: { anthropic: null, openai: null, google: null },
      replitAi: {},
      chromiumPath: CHROMIUM_PATH,
      browserCdpUrl: null,
      browserHeadless: true,
      isReplit: false,
      isDeployment: false,
      logLevel: 'info',
      ...opts.config,
    };

    // PGlite lives in memory, so the harness owns it (and keeps it across restarts); PostgreSQL is opened by the runtime.
    let ownDb: Db | null = null;
    if (!scratch) {
      ownDb = await openDb({ databaseUrl: null, dataDir, isDeployment: false }, { memory: true });
      const db = ownDb;
      cleanups.push(() => db.close());
    }

    const testing: RuntimeTestHooks = {
      llmFactories: Object.assign({}, ...(opts.extraProviders ?? []).map((p) => p.factories), llm.factories),
      allowPrivateHosts: ['127.0.0.1'],
      supervisor: opts.supervisor ?? { timing: { noProviderMs: 2_000, errorBackoffMinMs: 1_000, errorBackoffMaxMs: 10_000 } },
      ...(ownDb ? { db: ownDb } : {}),
      ...(opts.browserControl ? { browserControl: opts.browserControl } : {}),
    };

    let port = 0;
    const boot = async (): Promise<Runtime> => {
      const runtime = await createRuntime(config, { port, testing });
      await runtime.deps.settings.update({ idleSeconds: 0, ...opts.settings });
      port = await runtime.start();
      return runtime;
    };
    let runtime = await boot();
    let stopped = false;
    cleanups.push(() => (stopped ? undefined : runtime.stop()));

    const baseUrl = runtime.deps.publicBaseUrl();
    const api = new ApiClient(() => baseUrl);
    const clients: { close(): Promise<void> }[] = [];
    let visitorBrowser: Browser | null = null;
    cleanups.push(async () => {
      for (const c of clients.splice(0)) await c.close();
      await visitorBrowser?.close();
    });

    const failFast = () => (llm.scriptErrors.length ? `the model script failed: ${llm.scriptErrors.join(' | ')}` : null);

    const h: E2E = {
      baseUrl,
      get runtime() {
        return runtime;
      },
      get deps() {
        return runtime.deps;
      },
      llm,
      sites: { business, social },
      api,
      dataDir,
      dbKind: scratch ? 'postgres' : 'pglite',
      logs,

      setupCode() {
        const line = [...logs].reverse().find((l) => l.includes('First-run setup code:'));
        const code = line && /First-run setup code: ([A-Z0-9]{5}-[A-Z0-9]{5})/.exec(line)?.[1];
        if (!code) throw new Error('no setup code in the server log');
        return code;
      },

      async setup(password) {
        return api.post<AuthState>('/api/auth/setup', { setupCode: h.setupCode(), password });
      },

      async login(password) {
        return api.post<AuthState>('/api/auth/login', { password });
      },

      async events() {
        const c = await EventCollector.open(baseUrl, api.cookie);
        clients.push(c);
        return c;
      },

      async live() {
        const c = await LiveClient.open(baseUrl, api.cookie);
        clients.push(c);
        return c;
      },

      async visitor() {
        visitorBrowser ??= await chromium.launch({ executablePath: CHROMIUM_PATH, headless: true, args: ['--no-sandbox'] });
        return visitorBrowser.newContext({ userAgent: DESKTOP_UA, viewport: { width: 1280, height: 800 } });
      },

      waitFor(fn, waitOpts) {
        return waitFor(fn, waitOpts, failFast);
      },

      waitForApi<T, R>(apiPath: string, pick: (body: T) => R | null | undefined, waitOpts?: WaitOptions) {
        return waitFor(async () => pick(await api.get<T>(apiPath)), { message: `GET ${apiPath}`, ...waitOpts }, failFast);
      },

      async dbText() {
        const db = runtime.deps.db;
        const tables = await db.query<{ name: string }>(
          `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
        );
        const out: string[] = [];
        for (const { name } of tables) {
          const rows = await db.query<{ row: string }>(`SELECT t::text AS row FROM "${name.replace(/"/g, '""')}" t`);
          out.push(`## ${name}`, ...rows.map((r) => r.row));
        }
        return out.join('\n');
      },

      async restart(restartOpts = {}) {
        for (const c of clients.splice(0)) await c.close();
        await runtime.stop();
        if (restartOpts.wipeDataDir) {
          for (const entry of readdirSync(dataDir)) rmSync(path.join(dataDir, entry), { recursive: true, force: true });
        }
        runtime = await boot();
      },

      async crashRestart() {
        const crashed = runtime;
        for (const c of clients.splice(0)) await c.close();
        const pid = h.browserPid();
        if (pid) process.kill(pid, 'SIGKILL');
        // What dies with the process: its sockets and its database connections. Nothing else is run: no supervisor
        // shutdown, no browser state backup. The crashed runtime's frozen run never touches the database again.
        await crashed.http.close();
        if (scratch) await crashed.deps.db.close().catch(() => undefined);
        await waitFor(() => (pid ? findBrowserPid(path.join(dataDir, 'browser-profile')) === null : true), { message: 'the killed Chromium to exit' });
        runtime = await boot();
      },

      browserPid() {
        return findBrowserPid(path.join(dataDir, 'browser-profile'));
      },

      async stop() {
        stopped = true;
        try {
          for (const c of clients.splice(0)) await c.close();
          await runtime.stop();
        } finally {
          await cleanup();
        }
      },
    };
    return h;
  } catch (err) {
    await cleanup();
    throw err;
  }
}
