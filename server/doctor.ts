/**
 * `npm run doctor`: checks that this machine can run the app and says what to fix when it cannot.
 *
 *   Node version · data directory · encryption key · database · Chromium (launch, render, screenshot,
 *   live-view frames) · outbound web access from the browser · model provider keys · built dashboard
 *
 * Nothing is changed: the database check only reads, and the browser uses a throw-away profile.
 * Pass `--live` to also verify each provider key with the provider (a free credential check).
 * Exit code 1 when a required check fails.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CDPSession, Page } from 'playwright-core';
import { connectRemote, describeBrowserSearch, findChromium, type LaunchedBrowser, launchLocal, proxyFromEnv, redactEndpoint, redactUrls } from './browser/launch';
import { preparePortableChromium, type PortableBrowser } from './browser/portable';
import { loadConfig, type Config } from './config';
import { withPostgresTlsFallback } from './db';
import { MIGRATIONS } from './db/schema';
import { DEFAULT_FACTORIES, PROVIDER_LABELS } from './llm/providers';
import { setLogLevel } from './util/log';
import { errorMessage } from './util/misc';
import type { ProviderId } from '../shared/types';

type Level = 'ok' | 'warn' | 'fail' | 'info';

interface Result {
  level: Level;
  name: string;
  detail: string;
  /** What to do about it (shown for warnings and failures). */
  fix?: string;
}

const MARK: Record<Level, string> = { ok: '[ ok ]', warn: '[warn]', fail: '[FAIL]', info: '[info]' };
const results: Result[] = [];

function report(r: Result): void {
  results.push(r);
  console.log(`${MARK[r.level]} ${r.name}: ${r.detail}`);
  if (r.fix && r.level !== 'ok') console.log(`       -> ${r.fix}`);
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

// ───────────────────────────────────────────────────────────── checks

function checkNode(): void {
  const major = Number(process.versions.node.split('.')[0]);
  report(
    major >= 22
      ? { level: 'ok', name: 'Node.js', detail: `v${process.versions.node}` }
      : { level: 'fail', name: 'Node.js', detail: `v${process.versions.node} is too old`, fix: 'Use Node.js 22 or newer (on Replit: modules = ["nodejs-22"] in .replit).' },
  );
}

function checkDataDir(config: Config): void {
  const probe = path.join(config.dataDir, `.doctor-${process.pid}`);
  try {
    writeFileSync(probe, 'ok');
    rmSync(probe, { force: true });
    report({ level: 'ok', name: 'Data directory', detail: `${config.dataDir} is writable` });
  } catch (err) {
    report({ level: 'fail', name: 'Data directory', detail: `${config.dataDir} is not writable (${errorMessage(err)})`, fix: 'Point DATA_DIR at a writable directory.' });
  }
}

function checkSecrets(config: Config): void {
  if (config.appSecret) {
    report({ level: 'ok', name: 'Encryption key', detail: 'APP_SECRET is set' });
  } else if (config.databaseUrl) {
    report({
      level: 'warn',
      name: 'Encryption key',
      detail: 'APP_SECRET is not set, so the key is derived from DATABASE_URL',
      fix: 'Add an APP_SECRET secret (a long random string). Without it, saved API keys and logins become unreadable if the database password changes.',
    });
  } else {
    report({
      level: 'warn',
      name: 'Encryption key',
      detail: `APP_SECRET is not set, so a key file in ${config.dataDir} is used`,
      fix: 'Fine for local use. On a hosted deployment add an APP_SECRET secret so saved keys and logins survive a redeploy.',
    });
  }
  report(
    config.adminPassword
      ? { level: 'ok', name: 'Dashboard password', detail: 'ADMIN_PASSWORD is set' }
      : { level: 'info', name: 'Dashboard password', detail: 'not preset: the first visitor chooses it using the one-time setup code printed in the server log' },
  );
  report(
    config.publicBaseUrl
      ? { level: 'ok', name: 'Public address', detail: config.publicBaseUrl }
      : { level: 'info', name: 'Public address', detail: 'unknown (links in landing pages and notifications use http://localhost): set PUBLIC_BASE_URL when hosting outside Replit' },
  );
}

async function checkDatabase(config: Config): Promise<void> {
  if (!config.databaseUrl) {
    // The embedded database directory may be in use by a running server, so it is only exercised in memory.
    try {
      const { PGlite } = await import('@electric-sql/pglite');
      const pg = new PGlite();
      await pg.waitReady;
      await pg.query('select 1');
      await pg.close();
      report({
        level: config.isDeployment ? 'fail' : 'warn',
        name: 'Database',
        detail: `no DATABASE_URL: the embedded database in ${path.join(config.dataDir, 'pglite')} is used`,
        fix: config.isDeployment
          ? 'A published deployment has a temporary disk. Add a PostgreSQL database (Replit: Database tool) so DATABASE_URL is set.'
          : 'Fine for trying it out. For hosting, add a PostgreSQL database so DATABASE_URL is set and data survives redeploys.',
      });
    } catch (err) {
      report({ level: 'fail', name: 'Database', detail: `the embedded database failed to start (${errorMessage(err)})`, fix: 'Add a PostgreSQL database and set DATABASE_URL.' });
    }
    return;
  }

  const url = config.databaseUrl;
  let where = 'the configured server';
  try {
    where = new URL(url).hostname || where;
  } catch {
    /* keep the generic name */
  }
  const pgModule = await import('pg');
  const { Client } = pgModule.default ?? pgModule;
  type PgClient = InstanceType<typeof Client>;
  let client: PgClient | null = null;
  let downgraded = false;
  try {
    client = await withPostgresTlsFallback(
      url,
      async (options) => {
        const candidate = new Client({ ...options, connectionTimeoutMillis: 15_000 });
        try {
          await candidate.connect();
          return candidate;
        } catch (err) {
          await candidate.end().catch(() => undefined);
          throw err;
        }
      },
      () => {
        downgraded = true;
      },
    );
    const version = (await client.query('show server_version')).rows[0]?.server_version as string | undefined;
    let applied = 0;
    try {
      applied = (await client.query('select count(*)::int as n from schema_migrations')).rows[0]?.n ?? 0;
    } catch {
      applied = 0; // first boot has not happened yet
    }
    const schema = applied === 0 ? 'empty (the server creates the tables on first start)' : applied >= MIGRATIONS.length ? 'schema up to date' : `schema at ${applied}/${MIGRATIONS.length} (the server upgrades it on start)`;
    report({ level: 'ok', name: 'Database', detail: `PostgreSQL ${version ?? ''} at ${where}, ${schema}${downgraded ? ' (private network, no TLS offered by the server)' : ''}` });
  } catch (err) {
    const message = errorMessage(err);
    const tlsHint = /does not support SSL/i.test(message)
      ? 'This server does not offer TLS: add ?sslmode=disable to DATABASE_URL if it is on a private network.'
      : /self.signed|certificate/i.test(message)
        ? 'The server certificate could not be verified: add ?sslmode=no-verify to DATABASE_URL to accept it.'
        : 'Check DATABASE_URL (host, user, password, database name).';
    report({ level: 'fail', name: 'Database', detail: `cannot connect to PostgreSQL at ${where} (${redactUrls(message)})`, fix: tlsHint });
  } finally {
    await client?.end().catch(() => undefined);
  }
}

/** One live-view frame over the same DevTools screencast the dashboard uses. */
async function firstScreencastFrame(session: CDPSession, page: Page): Promise<number> {
  const frame = new Promise<number>((resolve) => {
    session.on('Page.screencastFrame', (event) => {
      session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
      resolve(Buffer.from(event.data, 'base64').length);
    });
  });
  await session.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 });
  // A repaint guarantees at least one frame even on an idle page.
  await page.evaluate(() => {
    document.body.style.background = '#f4f4f5';
  });
  try {
    return await withTimeout(frame, 10_000, 'The first live-view frame');
  } finally {
    await session.send('Page.stopScreencast').catch(() => undefined);
  }
}

async function checkBrowser(config: Config): Promise<void> {
  const viewport = { width: 1280, height: 800 };
  let launched: LaunchedBrowser | null = null;
  let profileDir: string | null = null;
  let label = 'Browser';
  try {
    if (config.browserCdpUrl) {
      label = 'Browser (remote)';
      launched = await withTimeout(connectRemote(config.browserCdpUrl, viewport), 40_000, 'Connecting to the remote browser');
    } else {
      const found = findChromium(config.chromiumPath, { fallback: true });
      if (found.note) report({ level: 'warn', name: 'Browser path', detail: found.note });
      let executablePath = found.path;
      let portable: PortableBrowser | null = null;
      if (executablePath?.startsWith('/repl/tools/')) {
        // The Replit workspace has its own Chromium that a published app does not get: check the browser the
        // published app will really use.
        report({ level: 'info', name: 'Browser location', detail: `${executablePath} belongs to the Replit workspace and does not exist inside a published app, so the bundled browser is checked instead` });
        executablePath = null;
      }
      if (!executablePath) {
        try {
          portable = await withTimeout(preparePortableChromium(), 120_000, 'Unpacking the bundled browser');
          executablePath = portable.path;
        } catch (err) {
          report({ level: 'fail', name: label, detail: `${found.error ?? 'No system Chromium was found'} The bundled browser could not be prepared (${errorMessage(err)}). Searched: ${describeBrowserSearch()}`, fix: 'Run npm install again so that the @sparticuz/chromium package is present, or set CHROMIUM_PATH, or set BROWSER_CDP_URL to a hosted browser.' });
          return;
        }
      }
      label = portable ? `Browser (bundled with the app, ${executablePath})` : `Browser (${executablePath})`;
      profileDir = mkdtempSync(path.join(os.tmpdir(), 'rainmaker-doctor-'));
      launched = await withTimeout(
        launchLocal({ executablePath, profileDir, headless: true, viewport, proxy: proxyFromEnv(), ...(portable ? { extraEnv: portable.env, extraArgs: portable.args } : {}) }),
        70_000,
        'Starting Chromium',
      );
    }
    const context = launched.context;
    const version = (launched.browser ?? context.browser())?.version() ?? 'unknown version';
    const page = await context.newPage();
    await page.setContent('<!doctype html><title>doctor</title><h1 style="font:40px sans-serif">Browser check</h1><button>Click</button>');
    const heading = await page.locator('h1').innerText();
    const shot = await page.screenshot({ type: 'jpeg', quality: 70 });
    const session = await context.newCDPSession(page);
    const frameBytes = await firstScreencastFrame(session, page);
    await session.detach().catch(() => undefined);
    if (heading !== 'Browser check' || shot.length < 1000) throw new Error('the page did not render');
    report({ level: 'ok', name: label, detail: `Chromium ${version}: renders, screenshots (${shot.length} bytes) and streams live-view frames (${frameBytes} bytes)` });

    try {
      const response = await page.goto('https://example.com/', { waitUntil: 'domcontentloaded', timeout: 25_000 });
      const title = await page.title();
      report({ level: 'ok', name: 'Web access from the browser', detail: `opened https://example.com (HTTP ${response?.status() ?? '?'}, "${title}")` });
    } catch (err) {
      report({
        level: 'warn',
        name: 'Web access from the browser',
        detail: `could not open https://example.com (${redactUrls(errorMessage(err)).split('\n')[0]})`,
        fix: 'The agent needs outbound internet access. Check the network or proxy settings of this machine.',
      });
    }
    await page.close().catch(() => undefined);
  } catch (err) {
    const message = redactUrls(errorMessage(err)).split('\n').slice(0, 6).join(' | ');
    report({
      level: 'fail',
      name: label,
      detail: config.browserCdpUrl ? `cannot use the remote browser at ${redactEndpoint(config.browserCdpUrl)} (${message})` : `Chromium failed (${message})`,
      fix: config.browserCdpUrl
        ? 'Check BROWSER_CDP_URL (it must be a reachable DevTools address, ws:// or http://).'
        : 'Missing system libraries are the usual cause. On Replit use the Nix "chromium" package and set CHROMIUM_PATH to `which chromium`; or set BROWSER_CDP_URL to a hosted browser.',
    });
  } finally {
    if (launched) {
      await withTimeout(launched.browser ? launched.browser.close() : launched.context.close(), 15_000, 'Closing the browser').catch(() => undefined);
    }
    if (profileDir) rmSync(profileDir, { recursive: true, force: true });
  }
}

async function checkProviders(config: Config, live: boolean): Promise<void> {
  const ids: ProviderId[] = ['anthropic', 'openai', 'google'];
  const present = ids.filter((id) => config.envKeys[id]);
  if (present.length === 0) {
    report({
      level: 'info',
      name: 'Model providers',
      detail: 'no provider key in the environment',
      fix: 'Add at least one key in the dashboard (Settings, AI providers) or as a secret: ANTHROPIC_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY.',
    });
    console.log('       -> Keys saved in the dashboard are stored encrypted in the database and are not listed here.');
    return;
  }
  for (const id of present) {
    const name = PROVIDER_LABELS[id];
    if (!live) {
      report({ level: 'ok', name, detail: 'key present in the environment (run with --live to verify it with the provider)' });
      continue;
    }
    try {
      await withTimeout(DEFAULT_FACTORIES[id](config.envKeys[id]!).validate(), 30_000, 'The credential check');
      report({ level: 'ok', name, detail: 'key accepted by the provider' });
    } catch (err) {
      report({ level: 'warn', name, detail: `key was not accepted (${redactUrls(errorMessage(err)).split('\n')[0]})`, fix: 'Check the key, its billing status and its permissions.' });
    }
  }
}

function checkDashboard(config: Config): void {
  report(
    existsSync(path.join(config.webDir, 'index.html'))
      ? { level: 'ok', name: 'Dashboard build', detail: `${config.webDir} is built` }
      : { level: 'warn', name: 'Dashboard build', detail: `${config.webDir} is missing`, fix: 'Run `npm run build` (the server only serves the API until the dashboard is built).' },
  );
}

// ───────────────────────────────────────────────────────────── main

async function main(): Promise<void> {
  const live = process.argv.includes('--live');
  setLogLevel('error');
  const config = loadConfig();
  console.log(`${config.appName} ${config.version} self-check${config.isReplit ? ' (Replit)' : ''}\n`);

  checkNode();
  checkDataDir(config);
  checkSecrets(config);
  await checkDatabase(config);
  await checkBrowser(config);
  await checkProviders(config, live);
  checkDashboard(config);

  const failed = results.filter((r) => r.level === 'fail').length;
  const warned = results.filter((r) => r.level === 'warn').length;
  console.log(
    failed > 0
      ? `\n${failed} required check${failed === 1 ? '' : 's'} failed${warned ? `, ${warned} warning${warned === 1 ? '' : 's'}` : ''}. Fix the [FAIL] lines above, then run this again.`
      : `\nReady to run${warned ? ` (${warned} warning${warned === 1 ? '' : 's'} above)` : ''}. Start the server with \`npm start\`.`,
  );
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(`[FAIL] self-check crashed: ${redactUrls(errorMessage(err))}`);
  process.exit(1);
});
