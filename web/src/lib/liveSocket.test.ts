import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveClientMessage } from '../../../shared/api';
import { LiveSocket, liveSocketUrl, type LiveSocketOptions, type LiveSocketState } from './liveSocket';
import { browserStatus, event } from './testFixtures';

class FakeSocket {
  readyState: WebSocket['readyState'] = 0;
  binaryType: BinaryType = 'blob';
  sent: LiveClientMessage[] = [];
  closed = false;
  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onclose: ((ev: CloseEvent) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data) as LiveClientMessage);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }
  text(msg: unknown) {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(msg) }));
  }
  frame(bytes = [0xff, 0xd8, 0xff, 0xd9]) {
    this.onmessage?.(new MessageEvent('message', { data: new Blob([new Uint8Array(bytes)]) }));
  }
  drop() {
    this.readyState = 3;
    this.onerror?.(new Event('error'));
    this.onclose?.(new Event('close') as CloseEvent);
  }
}

function setup(over: Partial<LiveSocketOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const frames: Blob[] = [];
  const states: LiveSocketState[] = [];
  const opts: LiveSocketOptions = {
    mode: 'stream',
    quality: 60,
    url: 'ws://test/ws/live',
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    onFrame: (b) => frames.push(b),
    onState: (s) => states.push(s),
    ...over,
  };
  const socket = new LiveSocket(opts);
  return { socket, sockets, frames, states, last: () => sockets[sockets.length - 1] };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('liveSocketUrl', () => {
  it('follows the page scheme', () => {
    expect(liveSocketUrl({ protocol: 'https:', host: 'a.example' })).toBe('wss://a.example/ws/live');
    expect(liveSocketUrl({ protocol: 'http:', host: 'localhost:5173' })).toBe('ws://localhost:5173/ws/live');
  });
});

describe('LiveSocket (stream)', () => {
  it('asks for its quality and a fresh frame on open, then hands frames over as JPEG blobs', () => {
    const t = setup();
    t.socket.start();
    expect(t.states).toEqual(['connecting']);
    t.last().open();
    expect(t.last().sent).toEqual([{ type: 'quality', quality: 60 }, { type: 'refresh' }]);
    t.last().frame();
    expect(t.frames).toHaveLength(1);
    expect(t.frames[0].type).toBe('image/jpeg');
    expect(t.socket.currentState).toBe('open');
    t.socket.stop();
    expect(t.last().closed).toBe(true);
    expect(t.socket.currentState).toBe('closed');
  });

  it('routes status, events and errors, and ignores junk', () => {
    const onStatus = vi.fn();
    const onEvent = vi.fn();
    const onServerError = vi.fn();
    const t = setup({ onStatus, onEvent, onServerError });
    t.socket.start();
    t.last().open();
    t.last().text({ type: 'status', status: browserStatus({ control: 'human' }) });
    t.last().text({ type: 'event', event: event(0, 'action', { x: 1, y: 2 }) });
    t.last().text({ type: 'error', message: 'Only one driver at a time.' });
    t.last().text({ type: 'mystery' });
    t.last().onmessage?.(new MessageEvent('message', { data: '{not json' }));
    expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ control: 'human' }));
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'action' }));
    expect(onServerError).toHaveBeenCalledWith('Only one driver at a time.');
    expect(t.frames).toHaveLength(0);
    t.socket.stop();
  });

  it('sends only while connected and clamps quality', () => {
    const t = setup();
    t.socket.start();
    expect(t.socket.send({ type: 'refresh' })).toBe(false);
    t.last().open();
    expect(t.socket.send({ type: 'text', text: 'hi' })).toBe(true);
    t.socket.setQuality(200);
    expect(t.last().sent.at(-1)).toEqual({ type: 'quality', quality: 90 });
    t.socket.setQuality(1);
    expect(t.last().sent.at(-1)).toEqual({ type: 'quality', quality: 20 });
    t.socket.stop();
  });

  it('reconnects with backoff after a drop and resumes with the latest quality', async () => {
    const t = setup();
    t.socket.start();
    t.last().open();
    t.socket.setQuality(45);
    t.last().drop();
    expect(t.socket.currentState).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(399);
    expect(t.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(t.sockets).toHaveLength(2);
    t.last().open();
    expect(t.last().sent[0]).toEqual({ type: 'quality', quality: 45 });
    expect(t.socket.currentState).toBe('open');
    t.socket.stop();
  });

  it('checks the session after repeated failures and gives up when it is gone', async () => {
    const checkAuth = vi.fn(async () => false);
    const t = setup({ checkAuth });
    t.socket.start();
    t.last().drop();
    await vi.advanceTimersByTimeAsync(600);
    expect(checkAuth).not.toHaveBeenCalled();
    t.last().drop();
    expect(checkAuth).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.socket.currentState).toBe('closed');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.sockets).toHaveLength(2);
  });

  it('keeps retrying while the session is valid, and retryNow skips the wait', async () => {
    const t = setup({ checkAuth: async () => true });
    t.socket.start();
    for (let i = 0; i < 4; i++) {
      t.last().drop();
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(t.sockets).toHaveLength(5);
    t.last().drop();
    t.socket.retryNow();
    expect(t.sockets).toHaveLength(6);
    t.socket.stop();
  });

  it('ignores a late close from a socket it already replaced', async () => {
    const t = setup();
    t.socket.start();
    const first = t.last();
    first.open();
    t.socket.retryNow();
    expect(first.closed).toBe(true);
    first.onclose?.(new Event('close') as CloseEvent);
    expect(t.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.sockets).toHaveLength(2);
    t.socket.stop();
  });
});

describe('LiveSocket (snapshot)', () => {
  it('takes one frame, closes, and fetches the next one later without flickering to "connecting"', async () => {
    const t = setup({ mode: 'snapshot', quality: 30, snapshotEveryMs: () => 5000 });
    t.socket.start();
    t.last().open();
    t.last().frame();
    expect(t.frames).toHaveLength(1);
    expect(t.sockets[0].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(4999);
    expect(t.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sockets).toHaveLength(2);
    expect(t.states.filter((s) => s === 'connecting')).toHaveLength(1);
    expect(t.socket.currentState).toBe('open');
    t.socket.stop();
  });

  it('falls back to backoff when no frame arrived', async () => {
    const t = setup({ mode: 'snapshot', quality: 30, snapshotEveryMs: () => 5000 });
    t.socket.start();
    t.last().open();
    t.last().drop();
    expect(t.socket.currentState).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(700);
    expect(t.sockets).toHaveLength(2);
    t.socket.stop();
  });
});

describe('LiveSocket (stopping while connecting)', () => {
  it('closes a still-connecting socket only once it opens, and never hands it to the client', () => {
    const t = setup();
    t.socket.start();
    const s = t.last();
    expect(s.readyState).toBe(0);
    t.socket.stop();
    // Closing now would make Chrome warn "WebSocket is closed before the connection is established".
    expect(s.closed).toBe(false);
    s.open();
    expect(s.closed).toBe(true);
    expect(s.sent).toEqual([]);
    expect(t.states.at(-1)).toBe('closed');
  });

  it('closes an open socket at once', () => {
    const t = setup();
    t.socket.start();
    t.last().open();
    t.socket.stop();
    expect(t.last().closed).toBe(true);
  });
});
