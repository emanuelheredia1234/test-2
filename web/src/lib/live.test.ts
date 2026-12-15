import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AuthState } from '../../../shared/types';
import { LiveStore, type EventSourceFactory, type LiveStoreOptions } from './live';
import { agentStatus, appState, event } from './testFixtures';

class FakeEventSource {
  readyState = 0;
  closed = false;
  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  constructor(readonly url: string) {}
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }
  emit(data: unknown) {
    this.onmessage?.(new MessageEvent('message', { data: typeof data === 'string' ? data : JSON.stringify(data) }));
  }
  /** The browser retries by itself (readyState CONNECTING) … */
  blip() {
    this.readyState = 0;
    this.onerror?.(new Event('error'));
  }
  /** … or gives up for good (HTTP error such as 401). */
  fail() {
    this.readyState = 2;
    this.onerror?.(new Event('error'));
  }
}

function setup(opts: { history?: AgentEvent[]; authenticated?: boolean } = {}) {
  const sources: FakeEventSource[] = [];
  const factory: EventSourceFactory = (url) => {
    const s = new FakeEventSource(url);
    sources.push(s);
    return s;
  };
  const list = vi.fn(async (q: { afterId?: number; limit?: number } = {}) => {
    const all = opts.history ?? [];
    return q.afterId ? all.filter((e) => e.id > (q.afterId ?? 0)) : all.slice(0, q.limit);
  });
  const authState = vi.fn(
    async (): Promise<AuthState> => ({
      configured: true,
      authenticated: opts.authenticated ?? true,
      setupCodeRequired: false,
      appName: 'Rainmaker',
    }),
  );
  const state = vi.fn(async () => appState({ agent: agentStatus({ phase: 'waiting_human' }) }));
  const onUnauthorized = vi.fn();
  const api = {
    events: { list, streamUrl: () => '/api/events/stream' },
    state,
    auth: { state: authState },
  } as unknown as NonNullable<LiveStoreOptions['api']>;
  const store = new LiveStore({ api, createEventSource: factory, onUnauthorized });
  return { store, sources, list, state, authState, onUnauthorized, last: () => sources[sources.length - 1] };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('LiveStore', () => {
  it('backfills history, then streams new events once each', async () => {
    const t = setup({ history: [event(3), event(2), event(1)] });
    const seen: number[] = [];
    t.store.onEvent((e) => seen.push(e.id));
    t.store.start();
    expect(t.store.getSnapshot().stream).toBe('connecting');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.store.getSnapshot().events.map((e) => e.id)).toEqual([3, 2, 1]);

    t.last().open();
    expect(t.store.getSnapshot().stream).toBe('open');
    t.last().emit(event(4));
    t.last().emit(event(4));
    t.last().emit(event(2));
    t.last().emit('garbage');
    t.last().emit({ id: 'x' });
    expect(t.store.getSnapshot().events.map((e) => e.id)).toEqual([4, 3, 2, 1]);
    // History is not re-announced; only genuinely new events reach listeners.
    expect(seen).toEqual([4]);
    t.store.stop();
  });

  it('announces ephemeral events every time and folds them into the snapshot', () => {
    const t = setup();
    const types: string[] = [];
    t.store.onEvent((e) => types.push(e.type));
    t.store.start();
    t.last().open();
    t.last().emit({ ...event(0, 'agent.status'), data: agentStatus({ phase: 'idle' }) });
    t.last().emit(event(0, 'action', { tool: 'click', x: 5, y: 6 }));
    t.last().emit(event(0, 'action', { tool: 'click', x: 7, y: 8 }));
    expect(types).toEqual(['agent.status', 'action', 'action']);
    expect(t.store.getSnapshot().agent?.phase).toBe('idle');
    expect(t.store.getSnapshot().lastAction).toMatchObject({ x: 7, y: 8 });
    t.store.stop();
  });

  it('notifies subscribers only on change', () => {
    const t = setup();
    const fn = vi.fn();
    t.store.subscribe(fn);
    t.store.start();
    t.last().open();
    const calls = fn.mock.calls.length;
    t.last().emit(event(9));
    expect(fn.mock.calls.length).toBe(calls + 1);
    t.last().emit(event(9));
    expect(fn.mock.calls.length).toBe(calls + 1);
    t.store.stop();
  });

  it('lets the browser retry transient errors and shows "reconnecting"', () => {
    const t = setup();
    t.store.start();
    t.last().open();
    t.last().blip();
    expect(t.store.getSnapshot().stream).toBe('reconnecting');
    expect(t.sources).toHaveLength(1);
    t.store.stop();
  });

  it('reconnects with backoff when the stream is closed, then backfills what was missed', async () => {
    const t = setup({ history: [event(2), event(1)] });
    t.store.start();
    await vi.advanceTimersByTimeAsync(0);
    t.last().open();
    t.last().fail();
    expect(t.authState).toHaveBeenCalledTimes(1);
    expect(t.store.getSnapshot().stream).toBe('reconnecting');
    expect(t.sources[0].closed).toBe(true);

    // First retry after 0.5 s ± 20 %.
    await vi.advanceTimersByTimeAsync(399);
    expect(t.sources).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(t.sources).toHaveLength(2);

    // While we were away, event 5 happened; the reconnect fetches it and fresh status.
    const missed = [event(5), event(2), event(1)];
    t.list.mockImplementation(async (q: { afterId?: number } = {}) => missed.filter((e) => e.id > (q.afterId ?? 0)));
    t.last().open();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.list).toHaveBeenLastCalledWith({ afterId: 2, limit: 200 });
    expect(t.store.getSnapshot().events.map((e) => e.id)).toEqual([5, 2, 1]);
    expect(t.store.getSnapshot().agent?.phase).toBe('waiting_human');
    t.store.stop();
  });

  it('backs off further after repeated failures', async () => {
    const t = setup();
    t.store.start();
    t.last().fail();
    await vi.advanceTimersByTimeAsync(600);
    expect(t.sources).toHaveLength(2);
    t.last().fail();
    await vi.advanceTimersByTimeAsync(700);
    // Second retry waits 1 s ± 20 %, so not yet.
    expect(t.sources).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(600);
    expect(t.sources).toHaveLength(3);
    t.store.stop();
  });

  it('stops and reports when the session is gone', async () => {
    const t = setup({ authenticated: false });
    t.store.start();
    t.last().fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.onUnauthorized).toHaveBeenCalledTimes(1);
    expect(t.store.getSnapshot().stream).toBe('idle');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.sources).toHaveLength(1);
  });

  it('forgets everything on reset', async () => {
    const t = setup({ history: [event(1)] });
    t.store.start();
    await vi.advanceTimersByTimeAsync(0);
    t.store.reset();
    expect(t.store.getSnapshot().events).toHaveLength(0);
    // The same id counts as new again after a reset (another account / fresh sign-in).
    expect(t.store.ingest(event(1))).toBe(true);
  });
});
