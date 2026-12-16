// Contract tests for the mock backend the dashboard is developed and screenshot-tested against.
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { encodeJpeg } from './mock/jpeg.mjs';
import { startMockServer } from './mock-server.mjs';

const CSRF = { 'X-Requested-With': 'rainmaker', 'Content-Type': 'application/json' };
let mock;
let webDir;

beforeAll(async () => {
  webDir = await mkdtemp(path.join(os.tmpdir(), 'rm-web-'));
  await mkdir(path.join(webDir, 'assets'));
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html><title>Rainmaker</title>');
  await writeFile(path.join(webDir, 'assets', 'app.js'), 'export {}');
  mock = await startMockServer({ port: 0, webDir, tickMs: 0, frameMs: 40, startDelayMs: 50 });
});

afterAll(async () => {
  await mock?.close();
  await rm(webDir, { recursive: true, force: true });
});

afterEach(async () => {
  mock.reset('ready');
});

const call = (p, init = {}) => fetch(mock.url + p, init);
const post = (p, body, headers = CSRF) => call(p, { method: 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });

/** Pumps an SSE response body into a growing text buffer; `waitFor` resolves once the text matches. */
function sseReader(res) {
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  const out = { text: '', ended: false };
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        out.text += decoder.decode(value, { stream: true });
      }
    } catch {
      // aborted
    }
    out.ended = true;
  })();
  out.waitFor = (pred) => until(() => (pred(out.text) ? out.text : null));
  return out;
}

function sseEvents(text) {
  return text
    .split('\n\n')
    .map((block) => {
      const data = block.split('\n').find((l) => l.startsWith('data: '));
      const id = block.split('\n').find((l) => l.startsWith('id: '));
      return data ? { id: id ? Number(id.slice(4)) : null, event: JSON.parse(data.slice(6)) } : null;
    })
    .filter(Boolean);
}

/** Opens /ws/live and collects messages. */
function openLive() {
  const ws = new WebSocket(mock.url.replace('http', 'ws') + '/ws/live');
  ws.binaryType = 'arraybuffer';
  const texts = [];
  const frames = [];
  ws.addEventListener('message', (e) => {
    if (typeof e.data === 'string') texts.push(JSON.parse(e.data));
    else frames.push(new Uint8Array(e.data));
  });
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('ws error')), { once: true });
  });
  const send = (msg) => ws.send(JSON.stringify(msg));
  return { ws, texts, frames, opened, send };
}

async function until(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const browserState = async () => (await call('/__mock/browser')).json();

describe('HTTP API', () => {
  it('requires the CSRF header on non-GET API calls', async () => {
    const res = await post('/api/agent/disable', undefined, {});
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'csrf' });
    const ok = await post('/api/agent/disable');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ enabled: false, phase: 'stopped' });
  });

  it('serves state and fixtures for the dashboard', async () => {
    const state = await (await call('/api/state')).json();
    expect(state.campaigns.length).toBeGreaterThan(0);
    expect(state.agent.phase).toBe('working');
    expect(state.browser.viewport).toEqual({ width: 1280, height: 800 });
    const metrics = await (await call('/api/metrics?days=7')).json();
    expect(metrics.series).toHaveLength(7);
    const help = await (await call('/api/help?status=open')).json();
    expect(help.length).toBeGreaterThan(0);
    const missing = await call('/api/nope');
    expect(missing.status).toBe(404);
  });

  it('walks login: 401 before, wrong password refused, then signed in', async () => {
    mock.reset('login');
    expect((await call('/api/state')).status).toBe(401);
    expect(await (await call('/api/auth/state')).json()).toMatchObject({ configured: true, authenticated: false });
    const wrong = await post('/api/auth/login', { password: 'nope' });
    expect(wrong.status).toBe(401);
    const right = await post('/api/auth/login', { password: 'demo-password' });
    expect(await right.json()).toMatchObject({ authenticated: true });
    expect((await call('/api/state')).status).toBe(200);
  });

  it('needs the one-time setup code on a fresh install', async () => {
    mock.reset('fresh');
    const noCode = await post('/api/auth/setup', { password: 'a-long-password' });
    expect(noCode.status).toBe(400);
    const ok = await post('/api/auth/setup', { password: 'a-long-password', setupCode: '123456' });
    expect(await ok.json()).toMatchObject({ configured: true, authenticated: true });
    const state = await (await call('/api/state')).json();
    expect(state.providers.some((p) => p.configured)).toBe(false);
    expect(state.campaigns).toEqual([]);
  });

  it('serves the SPA with the CSP header and 404s missing assets', async () => {
    const page = await call('/live');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(page.headers.get('content-security-policy')).toContain('connect-src');
    expect(await page.text()).toContain('<title>Rainmaker</title>');
    expect((await call('/assets/app.js')).status).toBe(200);
    expect((await call('/assets/missing.js')).status).toBe(404);
  });
});

describe('routes that mirror the real server', () => {
  const json = async (res, status = 200) => {
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body;
  };
  const events = () => mock.state.events;

  it('records a sale from the conversion webhook with the campaign key, as /hook/conversion does', async () => {
    const hook = (key, body, type = 'application/json') =>
      call(`/hook/conversion/cmp_sprout0001?key=${key}`, { method: 'POST', headers: { 'Content-Type': type }, body: type === 'application/json' ? JSON.stringify(body) : body });
    expect((await json(await hook('wrong', { amount: 5 }), 403)).code).toBe('forbidden');
    expect((await json(await call('/hook/conversion/cmp_nope?key=x', { method: 'POST' }), 404)).code).toBe('not_found');
    expect((await json(await hook('whk_demo_7f3a9c', { amount: 5, currency: 'euros' }), 400)).code).toBe('invalid');
    const before = mock.state.conversions.length;
    expect(await json(await hook('whk_demo_7f3a9c', { amount: 49, currency: 'eur', email: 'NOPE@example.com' }))).toEqual({ ok: true });
    expect(await json(await hook('whk_demo_7f3a9c', 'amount=&currency=&note=Zapier', 'application/x-www-form-urlencoded'))).toEqual({ ok: true });
    const [a, b] = mock.state.conversions.slice(before);
    expect(a).toMatchObject({ amount: 49, currency: 'EUR', source: 'webhook', leadId: null, note: 'Buyer nope@example.com (no matching lead)' });
    expect(b).toMatchObject({ amount: null, currency: 'USD', note: 'Zapier' });
    expect(events().filter((e) => e.type === 'conversion').length).toBeGreaterThanOrEqual(2);
    const metrics = await json(await call('/api/metrics?campaignId=cmp_sprout0001&days=7'));
    expect(metrics.revenueByCurrency[0]).toMatchObject({ currency: 'USD' });
    expect(metrics.revenueByCurrency.find((r) => r.currency === 'EUR')).toEqual({ currency: 'EUR', revenue: 49, conversions: 1, previousRevenue: 0 });
  });

  it('announces a deleted task with task.updated { deleted: true }, as DELETE /api/tasks/:id does', async () => {
    const task = mock.state.tasks[0];
    expect(await json(await call(`/api/tasks/${task.id}`, { method: 'DELETE', headers: CSRF }))).toEqual({ ok: true });
    const ev = events().at(-1);
    expect(ev).toMatchObject({ type: 'task.updated', title: `You deleted the task: ${task.title}`, data: { task: { id: task.id }, deleted: true } });
  });

  it('creates tracked links with the server rules and previews pages without counting them', async () => {
    const link = await json(await post('/api/links', { campaignId: 'cmp_sprout0001', targetUrl: 'shop.example.com/x', channel: 'Facebook Group' }));
    expect(link).toMatchObject({ targetUrl: 'https://shop.example.com/x', channel: 'facebook-group', clicks: 0 });
    expect((await json(await post('/api/links', { campaignId: 'cmp_sprout0001', targetUrl: 'http://10.1.2.3/' }), 400)).code).toBe('invalid');
    expect((await json(await post('/api/links', { campaignId: 'cmp_sprout0001', targetUrl: `${mock.url}/p/missing` }), 400)).error).toMatch(/no landing page/);

    const draft = mock.state.pages.find((pg) => pg.status === 'draft');
    expect((await call(`/p/${draft.slug}`)).status).toBe(404);
    const preview = await json(await post(`/api/pages/${draft.id}/preview`));
    const path = new URL(preview.url).pathname + new URL(preview.url).search;
    const res = await call(path);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(await res.text()).toContain(`action="/p/${draft.slug}/lead?preview=`);
    expect(draft.views).toBe(0);
    const leads = mock.state.leads.length;
    const lead = await call(`/p/${draft.slug}/lead${new URL(preview.url).search}`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=me%40example.com', redirect: 'manual',
    });
    expect(lead.status).toBe(303);
    expect(lead.headers.get('location')).toMatch(/\?preview=.+&thanks=1$/);
    expect(mock.state.leads.length).toBe(leads);
    // Another page's token opens nothing.
    const live = mock.state.pages.find((pg) => pg.status === 'published');
    const other = await json(await post(`/api/pages/${live.id}/preview`));
    expect((await call(`/p/${draft.slug}${new URL(other.url).search}`)).status).toBe(404);
  });

  it('serves usage per model, the webhook test, and the provider preference', async () => {
    const usage = await json(await call('/api/usage?days=30'));
    expect(usage.rows[0]).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet', role: 'agent' });
    expect(usage.totals.calls).toBe(usage.rows.reduce((a, r) => a + r.calls, 0));
    expect((await json(await post('/api/settings/notify-test'), 400)).error).toMatch(/Save a notification webhook/);
    await call('/api/settings', { method: 'PATCH', headers: CSRF, body: JSON.stringify({ notifyWebhookUrl: 'https://hooks.example.com/x' }) });
    expect(await json(await post('/api/settings/notify-test'))).toMatchObject({ ok: true, status: 200 });
    const providers = await json(await call('/api/providers'));
    expect(providers.find((pr) => pr.id === 'google').preference).toEqual({ agent: 2, fast: 1, research: 0, image: 0 });
    expect(providers.find((pr) => pr.id === 'anthropic').preference.image).toBeUndefined();
  });
});

describe('SSE stream', () => {
  it('streams persisted events with ids and replays after Last-Event-ID', async () => {
    const ac = new AbortController();
    const res = await call('/api/events/stream', { signal: ac.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const sse = sseReader(res);
    await sse.waitFor((t) => t.includes(': connected'));
    const emitted = await (await post('/__mock/emit', { type: 'lead.created', title: 'New lead: Test', level: 'success' })).json();
    const text = await sse.waitFor((t) => t.includes('New lead: Test'));
    const got = sseEvents(text).find((e) => e.event.title === 'New lead: Test');
    expect(got.id).toBe(emitted.id);
    ac.abort();

    await post('/__mock/emit', { type: 'step', title: 'While away' });
    const ac2 = new AbortController();
    const replay = await call('/api/events/stream', { signal: ac2.signal, headers: { 'Last-Event-ID': String(emitted.id) } });
    const replayed = sseEvents(await sseReader(replay).waitFor((t) => t.includes('While away')));
    expect(replayed.map((e) => e.event.title)).toEqual(['While away']);
    ac2.abort();
  });

  it('sends ephemeral events without an id', async () => {
    const ac = new AbortController();
    const sse = sseReader(await call('/api/events/stream', { signal: ac.signal }));
    await sse.waitFor((t) => t.includes(': connected'));
    await post('/__mock/emit', { type: 'action', persist: false, data: { tool: 'click', x: 1, y: 2 } });
    const [ev] = sseEvents(await sse.waitFor((t) => t.includes('"action"')));
    expect(ev.id).toBeNull();
    expect(ev.event.id).toBe(0);
    ac.abort();
  });

  it('refuses the stream without a session', async () => {
    mock.reset('login');
    expect((await call('/api/events/stream')).status).toBe(401);
  });
});

describe('/ws/live', () => {
  it('sends status, then JPEG frames at the requested size', async () => {
    const live = openLive();
    await live.opened;
    live.send({ type: 'quality', quality: 60 });
    live.send({ type: 'refresh' });
    await until(() => live.frames.length > 0);
    expect(live.texts[0]).toMatchObject({ type: 'status', status: { control: 'agent', viewport: { width: 1280, height: 800 } } });
    const jpeg = live.frames[0];
    expect([jpeg[0], jpeg[1]]).toEqual([0xff, 0xd8]);
    expect([jpeg.at(-2), jpeg.at(-1)]).toEqual([0xff, 0xd9]);
    live.ws.close();
  });

  it('ignores input until the owner takes control, then applies it in viewport coordinates', async () => {
    const live = openLive();
    await live.opened;
    await until(() => live.texts.length > 0);
    // The demo site has an e-mail field at (64,372) 340×50 once navigated.
    live.send({ type: 'nav', action: 'goto', url: 'https://sproutplanner.example/' });
    live.send({ type: 'mouse', action: 'click', x: 100, y: 390 });
    await new Promise((r) => setTimeout(r, 100));
    expect((await browserState()).url).not.toContain('sproutplanner');

    live.send({ type: 'control', control: 'human' });
    await until(() => live.texts.some((m) => m.type === 'status' && m.status.control === 'human'));
    live.send({ type: 'nav', action: 'goto', url: 'https://sproutplanner.example/' });
    await until(async () => (await browserState()).url?.includes('sproutplanner'));
    live.send({ type: 'mouse', action: 'click', x: 100, y: 390 });
    live.send({ type: 'text', text: 'owner@example.com' });
    live.send({ type: 'key', action: 'press', key: 'Backspace', code: 'Backspace' });
    const b = await until(async () => {
      const st = await browserState();
      return st.values?.email === 'owner@example.co' ? st : null;
    });
    expect(b.focus).toBe('email');
    live.send({ type: 'wheel', x: 640, y: 400, deltaX: 0, deltaY: 300 });
    await until(async () => (await browserState()).scrollY === 300);

    const log = await (await call('/__mock/input')).json();
    expect(log.find((l) => l.msg.type === 'mouse').control).toBe('agent');
    expect(log.filter((l) => l.msg.type === 'mouse').at(-1)).toMatchObject({ control: 'human', msg: { x: 100, y: 390 } });

    live.send({ type: 'control', control: 'agent' });
    await until(() => live.texts.some((m) => m.type === 'status' && m.status.control === 'agent' && live.texts.indexOf(m) > 1));
    live.ws.close();
  });

  it('forwards agent cursor and step events', async () => {
    const live = openLive();
    await live.opened;
    await until(() => live.texts.length > 0);
    await post('/__mock/emit', { type: 'action', persist: false, data: { tool: 'click', label: 'Post', x: 10, y: 20 } });
    await post('/__mock/emit', { type: 'lead.created', title: 'not forwarded' });
    await post('/__mock/emit', { type: 'step', title: 'Reading the thread' });
    const step = await until(() => live.texts.find((m) => m.type === 'event' && m.event.type === 'step'));
    expect(step.event.title).toBe('Reading the thread');
    expect(live.texts.some((m) => m.type === 'event' && m.event.type === 'action')).toBe(true);
    expect(live.texts.some((m) => m.type === 'event' && m.event.type === 'lead.created')).toBe(false);
    live.ws.close();
  });

  it('starts a stopped browser when someone watches', async () => {
    await post('/__mock/patch', { browserRunning: false });
    const live = openLive();
    await live.opened;
    await until(() => live.texts.some((m) => m.type === 'status' && m.status.running));
    await until(() => live.frames.length > 0);
    live.ws.close();
  });

  it('refuses the socket without a session', async () => {
    mock.reset('login');
    const live = openLive();
    await expect(live.opened).rejects.toThrow();
  });
});

describe('JPEG encoder', () => {
  it('writes a baseline 4:2:0 JPEG with the right dimensions', () => {
    const w = 33;
    const h = 17;
    const rgb = new Uint8Array(w * h * 3).map((_, i) => (i * 7) % 256);
    const jpeg = encodeJpeg(rgb, w, h, 70);
    const sof = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
    expect(sof).toBeGreaterThan(0);
    expect(jpeg.readUInt16BE(sof + 5)).toBe(h);
    expect(jpeg.readUInt16BE(sof + 7)).toBe(w);
    expect(jpeg[sof + 9]).toBe(3);
    // Luma sampled 2×2, chroma 1×1.
    expect(jpeg[sof + 11]).toBe(0x22);
    expect(jpeg.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
  });
});
