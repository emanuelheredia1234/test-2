import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { LiveServerMessage } from '../shared/api';
import type { LiveViewer } from '../server/browser/types';
import { createHttpServer, type HttpServer } from '../server/http/app';
import { createTestDeps, type TestDeps } from './fakes';

const PASSWORD = 'admin-password-123';

let deps: TestDeps;
let http: HttpServer;
let base: string;
let cookie: string;
let lastViewer: LiveViewer | null = null;

beforeAll(async () => {
  deps = await createTestDeps();
  deps.config.adminPassword = PASSWORD;
  const addViewer = deps.browser.addViewer.bind(deps.browser);
  deps.browser.addViewer = (viewer) => {
    lastViewer = viewer;
    return addViewer(viewer);
  };
  http = createHttpServer(deps);
  base = `http://127.0.0.1:${await http.listen(0, '127.0.0.1')}`;
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'rainmaker' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  cookie = login.headers.getSetCookie().find((c) => c.startsWith('rm_session='))!.split(';')[0]!;
});

afterAll(async () => {
  await http.close();
  await deps.close();
});

/** Reads an SSE response incrementally. */
function sseReader(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async until(predicate: (text: string) => boolean, timeoutMs = 3000): Promise<string> {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(buffer)) {
        if (Date.now() > deadline) throw new Error(`timed out; got: ${buffer}`);
        const { value, done } = await Promise.race([
          reader.read(),
          new Promise<{ value: undefined; done: true }>((r) => setTimeout(() => r({ value: undefined, done: true }), deadline - Date.now())),
        ]);
        if (done && !value) {
          if (predicate(buffer)) break;
          throw new Error(`stream ended; got: ${buffer}`);
        }
        buffer += decoder.decode(value, { stream: true });
      }
      return buffer;
    },
    cancel: () => reader.cancel(),
  };
}

describe('SSE /api/events/stream', () => {
  it('delivers persisted (with id) and ephemeral (without id) events', async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events/stream`, { headers: { cookie }, signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const sse = sseReader(res);
    await sse.until((t) => t.includes('retry: 3000'));

    const event = await deps.bus.emit({ type: 'log', level: 'info', title: 'hello from the bus' });
    const text = await sse.until((t) => t.includes('hello from the bus'));
    expect(text).toContain(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);

    deps.bus.ephemeral('agent.status', { phase: 'working' });
    const after = await sse.until((t) => t.includes('"agent.status"'));
    const line = after.split('\n\n').find((chunk) => chunk.includes('"agent.status"'))!;
    expect(line.startsWith('data: ')).toBe(true);
    expect(JSON.parse(line.slice(6))).toMatchObject({ id: 0, type: 'agent.status', data: { phase: 'working' } });
    controller.abort();
  });

  it('replays missed persisted events after Last-Event-ID', async () => {
    const first = await deps.bus.emit({ type: 'log', title: 'missed-1' });
    const second = await deps.bus.emit({ type: 'log', title: 'missed-2' });
    const third = await deps.bus.emit({ type: 'log', title: 'missed-3' });
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events/stream`, { headers: { cookie, 'last-event-id': String(first.id) }, signal: controller.signal });
    const sse = sseReader(res);
    const text = await sse.until((t) => t.includes('missed-3'));
    expect(text).not.toContain('missed-1');
    expect(text.indexOf(`id: ${second.id}`)).toBeLessThan(text.indexOf(`id: ${third.id}`));
    await deps.bus.emit({ type: 'log', title: 'live-after-replay' });
    await sse.until((t) => t.includes('live-after-replay'));
    controller.abort();
  });
});

function connect(headers: Record<string, string>, origin?: string): WebSocket {
  return new WebSocket(`${base.replace('http', 'ws')}/ws/live`, { headers, origin });
}

function rejection(ws: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('open', () => reject(new Error('connection was accepted')));
    ws.on('error', () => undefined);
  });
}

/** Collects text messages as parsed JSON and binary frames as Buffers. */
function collector(ws: WebSocket) {
  const texts: LiveServerMessage[] = [];
  const frames: Buffer[] = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) frames.push(Buffer.from(data as Buffer));
    else texts.push(JSON.parse(data.toString()) as LiveServerMessage);
  });
  const waitFor = async <T>(check: () => T | undefined, timeoutMs = 3000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = check();
      if (found !== undefined) return found;
      if (Date.now() > deadline) throw new Error(`timed out; messages: ${JSON.stringify(texts)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { texts, frames, waitFor };
}

describe('WS /ws/live', () => {
  it('rejects connections without a session or from another origin', async () => {
    expect(await rejection(connect({}, base))).toBe(401);
    expect(await rejection(connect({ cookie: 'rm_session=forged.value' }, base))).toBe(401);
    expect(await rejection(connect({ cookie }, 'https://evil.example'))).toBe(403);
    expect(await rejection(connect({ cookie }))).toBe(403);
  });

  it('streams status, frames and agent events; forwards owner input to the browser', async () => {
    const ws = connect({ cookie }, base);
    const live = collector(ws);
    await new Promise((resolve) => ws.once('open', resolve));

    const status = await live.waitFor(() => live.texts.find((m) => m.type === 'status'));
    expect(status).toMatchObject({ type: 'status', status: { mode: 'local' } });
    await live.waitFor(() => (deps.browser.running ? true : undefined));
    expect(deps.browser.status().viewers).toBe(1);

    ws.send(JSON.stringify({ type: 'control', control: 'human' }));
    await live.waitFor(() => live.texts.find((m) => m.type === 'status' && m.status.control === 'human'));
    expect(deps.browser.actions.some((a) => a.action === 'viewer:control')).toBe(true);

    ws.send(JSON.stringify({ type: 'mouse', action: 'click', x: 10, y: 20, button: 'left' }));
    await live.waitFor(() => deps.browser.actions.find((a) => a.action === 'viewer:mouse'));

    ws.send('not json');
    ws.send(JSON.stringify({ type: 'mouse', action: 'teleport', x: 1, y: 1 }));
    await live.waitFor(() => (live.texts.filter((m) => m.type === 'error').length >= 2 ? true : undefined));

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    lastViewer!.onFrame(jpeg);
    const frame = await live.waitFor(() => live.frames[0]);
    expect(frame.equals(jpeg)).toBe(true);

    deps.bus.ephemeral('action', { tool: 'click', label: 'Sign in', x: 5, y: 6 });
    deps.bus.ephemeral('browser', { ignored: true });
    await deps.bus.emit({ type: 'step', title: 'Step 1', data: { index: 1 } });
    await live.waitFor(() => live.texts.find((m) => m.type === 'event' && m.event.type === 'step'));
    const forwarded = live.texts.filter((m) => m.type === 'event').map((m) => (m.type === 'event' ? m.event.type : ''));
    expect(forwarded).toEqual(['action', 'step']);

    deps.browser.setControl('agent');
    ws.close();
    await live.waitFor(() => (deps.browser.status().viewers === 0 ? true : undefined));
  });
});
