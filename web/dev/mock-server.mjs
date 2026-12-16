#!/usr/bin/env node
// Mock Rainmaker backend for developing and testing the dashboard without a real server:
// serves dist/web, every /api route with in-memory fixtures, SSE at /api/events/stream and a fake /ws/live.
//
//   node web/dev/mock-server.mjs [--port 0] [--scenario ready|fresh|login] [--web dist/web] [--tick 4000] [--latency 0]
//
// Test hooks (no auth/CSRF): POST /__mock/reset {scenario}, POST /__mock/emit {event}, POST /__mock/drop {target},
// POST /__mock/tick {n}, POST /__mock/patch {...; wsDown: true refuses live-view sockets}, GET|DELETE /__mock/input,
// GET /__mock/browser.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRouter, HttpError, notFound, parseBody } from './mock/http.mjs';
import { createLiveHub } from './mock/live.mjs';
import { registerBrainSettings } from './mock/routes-brain-settings.mjs';
import { registerCore } from './mock/routes-core.mjs';
import { registerSelling } from './mock/routes-selling.mjs';
import { startSimulation, tick } from './mock/sim.mjs';
import { browserStatus, createState, disposeState, emit, emitStatus, SCENARIOS } from './mock/state.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const CSP =
  "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; frame-src 'self'; object-src 'none'; base-uri 'self'";
const PUBLIC_API = new Set(['/api/auth/state', '/api/auth/setup', '/api/auth/login']);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain',
};

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sendError(res, err) {
  if (res.headersSent) return res.destroy();
  if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message, code: err.code });
  sendJson(res, 500, { error: 'Mock server error', code: 'internal' });
  process.stderr.write(`[mock] ${err?.stack ?? err}\n`);
}

async function serveStatic(req, res, webDir, pathname) {
  const file = path.resolve(webDir, `.${decodeURIComponent(pathname)}`);
  if (!file.startsWith(webDir)) throw notFound();
  const info = await stat(file).catch(() => null);
  const target = info?.isFile() ? file : path.extname(pathname) ? null : path.join(webDir, 'index.html');
  const targetInfo = target ? await stat(target).catch(() => null) : null;
  if (!target || !targetInfo) {
    if (target) return sendJson(res, 503, { error: `No build found in ${webDir}. Run: npx vite build`, code: 'no_build' });
    throw notFound();
  }
  const ext = path.extname(target);
  const headers = {
    'content-type': TYPES[ext] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
    'cache-control': target.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  if (ext === '.html') headers['content-security-policy'] = CSP;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  createReadStream(target).pipe(res);
}

export async function startMockServer(options = {}) {
  const {
    port = 0, host = '127.0.0.1', webDir = path.join(repoRoot, 'dist/web'), scenario = 'ready', tickMs = 4000, latencyMs = 0,
    password = 'demo-password', setupCode = '123456', chatDelays, frameMs, startDelayMs, pingMs = 20_000, quiet = true,
  } = options;
  const root = path.resolve(webDir);
  const router = createRouter();
  registerBrainSettings(router); // before core: first match wins
  registerCore(router);
  registerSelling(router);
  const sseClients = new Set();
  let s = null;
  let baseUrl = '';
  let stopSim = () => {};
  const hub = createLiveHub(() => s, { frameMs, startDelayMs });

  const toSse = (ev) => {
    const frame = `${ev.id ? `id: ${ev.id}\n` : ''}data: ${JSON.stringify(ev)}\n\n`;
    for (const c of sseClients) c.write(frame);
  };

  function reset(name) {
    if (!SCENARIOS.includes(name)) throw new HttpError(400, 'invalid', `Unknown scenario ${name}`);
    stopSim();
    if (s) disposeState(s);
    s = createState({ scenario: name, password, setupCode, baseUrl });
    s.chatDelays = chatDelays;
    s.listeners.add(toSse);
    hub.attach(s);
    stopSim = tickMs > 0 ? startSimulation(s, tickMs) : () => {};
    for (const c of sseClients) c.end();
    sseClients.clear();
    hub.dropAll();
  }

  function openSse(req, res) {
    if (!s.auth.authenticated) return sendJson(res, 401, { error: 'Sign in first', code: 'unauthorized' });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write(': connected\n\n');
    const last = Number(req.headers['last-event-id']) || 0;
    if (last) for (const ev of s.events.filter((e) => e.id > last)) res.write(`id: ${ev.id}\ndata: ${JSON.stringify(ev)}\n\n`);
    sseClients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), pingMs);
    req.on('close', () => {
      clearInterval(ping);
      sseClients.delete(res);
    });
  }

  async function control(req, res, url) {
    const body = (await parseBody(req)) ?? {};
    const route = `${req.method} ${url.pathname}`;
    if (route === 'POST /__mock/reset') reset(body.scenario ?? s.scenario);
    else if (route === 'POST /__mock/emit') return sendJson(res, 200, emit(s, body.type, body));
    else if (route === 'POST /__mock/tick') tick(s, Number(body.n) || 0);
    else if (route === 'POST /__mock/drop') {
      if (body.target !== 'ws') for (const c of sseClients) c.destroy();
      if (body.target !== 'sse') hub.dropAll();
    } else if (route === 'POST /__mock/patch') {
      for (const k of ['warnings', 'storage', 'spentToday', 'enabled', 'control', 'wsDown']) if (k in body) s[k] = body[k];
      if ('browserRunning' in body) s.browser.running = !!body.browserRunning;
      if ('browserError' in body) s.browser.lastError = body.browserError;
      s.browser.touch(true);
      emitStatus(s);
    } else if (route === 'GET /__mock/input') return sendJson(res, 200, hub.inputLog);
    else if (route === 'DELETE /__mock/input') hub.inputLog.length = 0;
    else if (route === 'GET /__mock/browser') {
      const t = s.browser.tab;
      return sendJson(res, 200, { ...browserStatus(s), viewers: hub.size, scrollY: t.scrollY, focus: t.focus, values: t.values, version: s.browser.version });
    } else throw notFound('Unknown mock control route');
    return sendJson(res, 200, { ok: true });
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', baseUrl);
    const { pathname } = url;
    try {
      if (pathname.startsWith('/__mock/')) return await control(req, res, url);
      if (latencyMs && pathname.startsWith('/api/')) await new Promise((r) => setTimeout(r, latencyMs));
      if (pathname === '/api/events/stream') return openSse(req, res);
      const match = router.match(req.method ?? 'GET', pathname);
      if (pathname.startsWith('/api/')) {
        if (!match) throw notFound('No such API route');
        if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'rainmaker') throw new HttpError(403, 'csrf', 'Missing X-Requested-With header');
        if (!PUBLIC_API.has(pathname) && !s.auth.authenticated) throw new HttpError(401, 'unauthorized', 'Sign in first');
      }
      if (match?.methodNotAllowed) throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      if (match) {
        const out = await match.handler({ s, params: match.params, query: url.searchParams, body: await parseBody(req), req });
        if (out?.__raw) {
          res.writeHead(out.status, out.headers);
          return res.end(out.body);
        }
        return sendJson(res, 200, out);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw notFound();
      return await serveStatic(req, res, root, pathname);
    } catch (err) {
      sendError(res, err);
    }
  }

  const server = http.createServer((req, res) => void handle(req, res));
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', baseUrl).pathname === '/ws/live') hub.handleUpgrade(req, socket, head);
    else socket.destroy();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  baseUrl = `http://${host}:${address.port}`;
  reset(scenario);
  if (!quiet) process.stdout.write(`[mock] Rainmaker mock API on ${baseUrl} (scenario: ${scenario})\n`);

  return {
    url: baseUrl,
    port: address.port,
    get state() {
      return s;
    },
    inputLog: hub.inputLog,
    reset,
    async close() {
      stopSim();
      disposeState(s);
      hub.close();
      for (const c of sseClients) c.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split('=');
    const value = inline ?? argv[++i];
    if (flag === '--port') out.port = Number(value);
    else if (flag === '--host') out.host = value;
    else if (flag === '--web') out.webDir = path.resolve(value);
    else if (flag === '--scenario') out.scenario = value;
    else if (flag === '--tick') out.tickMs = Number(value);
    else if (flag === '--latency') out.latencyMs = Number(value);
    else if (flag === '--password') out.password = value;
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  const mock = await startMockServer({ quiet: false, ...opts });
  process.stdout.write(`[mock] demo password: ${opts.password ?? 'demo-password'} · setup code (fresh scenario): 123456\n`);
  const stop = () => void mock.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
