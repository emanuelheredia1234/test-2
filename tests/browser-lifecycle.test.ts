import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ControlGate, HUMAN_IDLE_RELEASE_MS } from '../server/browser/control';
import { createBrowserController } from '../server/browser/controller';
import { browserEnv, findChromium, proxyFromEnv, redactEndpoint, redactUrls } from '../server/browser/launch';
import { formatElement } from '../server/browser/observe';
import { createTestBase } from './helpers';
import { jpegSize, startFixtureServers, until, type FixtureServers } from './fixtures/browser/server';

const CHROMIUM = process.env.TEST_CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';

let srv: FixtureServers;

beforeAll(async () => {
  srv = await startFixtureServers();
});

afterAll(async () => {
  await srv?.close();
});

describe('cloud browser recovery and remote mode', () => {
  it('relaunches after the browser dies and says so in the next snapshot', async () => {
    const base = await createTestBase({ chromiumPath: CHROMIUM, browserCdpUrl: null });
    const b = createBrowserController({ config: base.config, repos: base.repos, box: base.box, settings: base.settings, bus: base.bus, allowHosts: () => ['127.0.0.1'] });
    try {
      await b.ensureStarted();
      expect((await b.navigate(`${srv.base}/next.html`)).ok).toBe(true);
      const profile = path.join(base.config.dataDir, 'browser-profile');
      try {
        execFileSync('pkill', ['-9', '-f', `user-data-dir=${profile}`]);
      } catch {
        /* pkill exits non-zero when it matched nothing */
      }
      expect(await until(() => !b.status().running, 10_000)).toBe(true);
      expect(b.status().lastError).toMatch(/closed unexpectedly/);
      const snap = await b.observe({ screenshot: false });
      expect(b.status().running).toBe(true);
      expect(snap.notices.join(' ')).toMatch(/stopped unexpectedly and was restarted/);
      expect((await b.navigate(`${srv.base}/next.html`)).ok).toBe(true);
    } finally {
      await b.stop();
      await base.close();
    }
  });

  it('connects to a remote browser over CDP', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'rm-remote-'));
    const proc = spawn(CHROMIUM, ['--headless', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'], { stdio: 'ignore' });
    const base = await createTestBase({ chromiumPath: '/nonexistent/chrome', chromiumFallback: false, browserCdpUrl: null });
    try {
      let port = '';
      await until(() => {
        try {
          port = readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0] ?? '';
        } catch {
          port = '';
        }
        return port !== '';
      }, 10_000);
      await base.settings.update({ browser: { cdpUrl: `http://127.0.0.1:${port}` } });
      const b = createBrowserController({ config: base.config, repos: base.repos, box: base.box, settings: base.settings, bus: base.bus, allowHosts: () => ['127.0.0.1'] });
      await b.ensureStarted();
      expect(b.status().running).toBe(true);
      expect(b.status().mode).toBe('remote');
      const res = await b.navigate(`${srv.base}/next.html`);
      expect(res.ok, res.message).toBe(true);
      const snap = await b.observe();
      expect(snap.title).toBe('Next Page');
      expect(jpegSize(Buffer.from(snap.screenshot!.data, 'base64'))).toEqual({ width: 1280, height: 800 });
      expect((await b.navigate(`${srv.privateBase}/secret`)).ok).toBe(false);
      await b.stop();
      expect(proc.exitCode).toBeNull();
    } finally {
      const exited = proc.exitCode !== null ? Promise.resolve() : new Promise((r) => proc.once('exit', r));
      proc.kill('SIGKILL');
      await exited;
      await base.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('cloud browser helpers', () => {
  it('releases a forgotten human hold after 10 minutes without viewers or input', () => {
    const gate = new ControlGate();
    gate.set('human');
    const now = Date.now();
    expect(gate.shouldRelease(0, now + 60_000)).toBe(false);
    expect(gate.shouldRelease(1, now + HUMAN_IDLE_RELEASE_MS + 1_000)).toBe(false);
    expect(gate.shouldRelease(0, now + HUMAN_IDLE_RELEASE_MS + 1_000)).toBe(true);
    gate.touch(now + HUMAN_IDLE_RELEASE_MS);
    expect(gate.shouldRelease(0, now + HUMAN_IDLE_RELEASE_MS + 1_000)).toBe(false);
    gate.set('agent');
    expect(gate.shouldRelease(0, now + 10 * HUMAN_IDLE_RELEASE_MS)).toBe(false);
  });

  it('builds proxy settings from the environment', () => {
    expect(proxyFromEnv({})).toBeNull();
    const p = proxyFromEnv({ HTTPS_PROXY: 'http://user:p%40ss@proxy.internal:3128', NO_PROXY: '.corp.example,10.0.0.0/8,::1,*' });
    expect(p).toEqual({
      server: 'http://proxy.internal:3128',
      username: 'user',
      password: 'p@ss',
      bypass: '.corp.example,10.0.0.0/8,[::1],localhost,127.0.0.1',
    });
    expect(proxyFromEnv({ https_proxy: 'proxy:8080' })?.server).toBe('http://proxy:8080');
  });

  it('keeps the app secrets out of the browser process environment', () => {
    const env = browserEnv({
      PATH: '/usr/bin',
      HOME: '/home/app',
      DISPLAY: ':0',
      HTTPS_PROXY: 'http://proxy:3128',
      APP_SECRET: 'a',
      ADMIN_PASSWORD: 'b',
      DATABASE_URL: 'postgres://u:p@db/x',
      PGPASSWORD: 'c',
      ANTHROPIC_API_KEY: 'd',
      OPENAI_API_KEY: 'e',
      GEMINI_API_KEY: 'f',
      GITHUB_TOKEN: 'g',
    });
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/app', DISPLAY: ':0', HTTPS_PROXY: 'http://proxy:3128' });
  });

  it('finds Chromium and explains a bad CHROMIUM_PATH', () => {
    expect(findChromium(CHROMIUM).path).toBe(CHROMIUM);
    expect(findChromium(null).path).toBeTruthy();
    const bad = findChromium('/nonexistent/chrome');
    // With the fallback (what the server uses), a wrong configured path is reported but the search still runs.
    const rescued = findChromium('/nonexistent/chrome', { fallback: true });
    expect(rescued.path).toBeTruthy();
    expect(rescued.error).toBeNull();
    expect(rescued.note).toContain('/nonexistent/chrome');
    expect(bad.path).toBeNull();
    expect(bad.error).toContain('/nonexistent/chrome');
  });

  it('keeps tokens in remote browser addresses out of messages', () => {
    expect(redactEndpoint('wss://user:pw@cdp.example.com:3000/chrome?token=abc')).toBe('wss://cdp.example.com:3000');
    expect(redactUrls('connect failed: ws://cdp.example.com/devtools/browser/x?token=abc (timeout)')).toBe('connect failed: ws://cdp.example.com (timeout)');
    expect(redactEndpoint('not a url')).toBe('the configured address');
  });

  it('formats elements for the model', () => {
    expect(formatElement({ index: 12, tag: 'button', role: 'button', name: 'Sign in', attrs: {}, x: 640, y: 220, inViewport: true })).toBe('[12] button "Sign in" (640,220)');
    expect(
      formatElement({ index: 13, tag: 'input', role: 'textbox', name: 'Email', attrs: { type: 'email', placeholder: 'Email', value: '' }, x: 640, y: 180, inViewport: true }),
    ).toBe('[13] input type=email placeholder="Email" value="" (640,180)');
    expect(formatElement({ index: 3, tag: 'div', role: 'button', name: 'Menu', attrs: { expanded: 'false' }, x: 1, y: 2, inViewport: false })).toBe(
      '[3] div role=button "Menu" expanded=false',
    );
  });
});

describe('cloud browser without Chromium', () => {
  it('reports a clear error and never throws', async () => {
    const base = await createTestBase({ chromiumPath: '/nonexistent/chrome', chromiumFallback: false, browserCdpUrl: null });
    try {
      const broken = createBrowserController({ config: base.config, repos: base.repos, box: base.box, settings: base.settings, bus: base.bus });
      await broken.ensureStarted();
      expect(broken.status().running).toBe(false);
      expect(broken.status().lastError).toContain('CHROMIUM_PATH');
      const res = await broken.navigate('https://example.com');
      expect(res.ok).toBe(false);
      expect(res.message).toContain('not available');
      const snap = await broken.observe();
      expect(snap.notices.join(' ')).toContain('not available');
      expect((await broken.readPage()).totalChars).toBe(0);
      await broken.handleViewerMessage({ type: 'refresh' });
      await broken.saveState();
      await broken.stop();
      await expect(broken.screenshot()).rejects.toThrow(/not available/);
    } finally {
      await base.close();
    }
  });

  it('explains an unreachable remote browser', async () => {
    const base = await createTestBase({ chromiumPath: '/nonexistent/chrome', chromiumFallback: false, browserCdpUrl: 'http://127.0.0.1:9/devtools?token=s3cret-token' });
    try {
      const remote = createBrowserController({ config: base.config, repos: base.repos, box: base.box, settings: base.settings, bus: base.bus });
      expect(remote.status().mode).toBe('remote');
      await remote.ensureStarted();
      expect(remote.status().running).toBe(false);
      expect(remote.status().lastError).toMatch(/Could not connect to the remote browser at http:\/\/127\.0\.0\.1:9:/);
      expect(remote.status().lastError).not.toContain('s3cret');
      expect((await remote.click({ index: 1 })).ok).toBe(false);
    } finally {
      await base.close();
    }
  });
});
