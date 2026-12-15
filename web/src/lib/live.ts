import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { AgentEvent, AgentStatus, BrowserStatus } from '../../../shared/types';
import { api as defaultApi, notifyUnauthorized, type Api } from './api';
import { backoffDelay } from './backoff';
import { applyEvent, EMPTY_LIVE, isAgentEvent, mergeEvents, type LiveSnapshot, type StreamState } from './liveState';

type EventSourceLike = Pick<EventSource, 'close' | 'readyState'> & {
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
};
export type EventSourceFactory = (url: string) => EventSourceLike;

export interface LiveStoreOptions {
  api?: Pick<Api, 'events' | 'state' | 'auth'>;
  createEventSource?: EventSourceFactory;
  /** Called when the stream is refused and the auth check says the session is gone. */
  onUnauthorized?: () => void;
  now?: () => number;
}

const CLOSED = 2;
const BACKFILL = 60;
const SEEN_CAP = 2000;
/** After this long in the background the connection may have died silently: reconnect on return. */
const STALE_AFTER_HIDDEN_MS = 30_000;

/**
 * The dashboard's live state: agent status, browser status and the activity feed, fed by the SSE stream
 * (/api/events/stream) with reconnect + backfill, de-duplicated by event id. Read it with `useLive`.
 */
export class LiveStore {
  private snap: LiveSnapshot = EMPTY_LIVE;
  private readonly listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(ev: AgentEvent) => void>();
  private readonly seen = new Set<number>();
  private source: EventSourceLike | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private everOpened = false;
  private running = false;
  private hiddenAt: number | null = null;
  private readonly api: Pick<Api, 'events' | 'state' | 'auth'>;
  private readonly createSource: EventSourceFactory;
  private readonly onUnauthorized?: () => void;
  private readonly now: () => number;

  constructor(opts: LiveStoreOptions = {}) {
    this.api = opts.api ?? defaultApi;
    this.createSource = opts.createEventSource ?? ((url) => new EventSource(url, { withCredentials: true }));
    this.onUnauthorized = opts.onUnauthorized;
    this.now = opts.now ?? Date.now;
  }

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  readonly getSnapshot = (): LiveSnapshot => this.snap;

  /** Every new event (persisted or ephemeral), after de-duplication. Returns unsubscribe. */
  onEvent(fn: (ev: AgentEvent) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  private set(next: LiveSnapshot): void {
    if (next === this.snap) return;
    this.snap = next;
    for (const fn of this.listeners) fn();
  }

  /** Seed from /api/state on first paint (and after reconnects). */
  hydrate(state: { agent?: AgentStatus | null; browser?: BrowserStatus | null }): void {
    this.set({
      ...this.snap,
      agent: state.agent ?? this.snap.agent,
      browser: state.browser ?? this.snap.browser,
    });
  }

  setAgent(agent: AgentStatus): void {
    this.set({ ...this.snap, agent });
  }

  setBrowser(browser: BrowserStatus): void {
    this.set({ ...this.snap, browser });
  }

  /** Apply one event; returns false when it was a duplicate. */
  ingest(ev: AgentEvent, notify = true): boolean {
    if (ev.id > 0) {
      if (this.seen.has(ev.id)) return false;
      this.seen.add(ev.id);
      if (this.seen.size > SEEN_CAP) {
        const oldest = this.seen.values().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
    }
    this.set(applyEvent(this.snap, ev, this.now()));
    if (notify) for (const fn of this.eventListeners) fn(ev);
    return true;
  }

  /** Older history for "show more" in the feed (not announced to event listeners). */
  addHistory(events: readonly AgentEvent[]): void {
    for (const e of events) if (e.id > 0) this.seen.add(e.id);
    this.set({ ...this.snap, events: mergeEvents(this.snap.events, events, Number.MAX_SAFE_INTEGER) });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.backfill(false);
    this.open();
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
    if (typeof window !== 'undefined') window.addEventListener('online', this.onOnline);
  }

  stop(): void {
    this.running = false;
    this.closeSource();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
    if (typeof window !== 'undefined') window.removeEventListener('online', this.onOnline);
    this.setStream('idle');
  }

  /** Forget everything (sign-out). */
  reset(): void {
    this.stop();
    this.seen.clear();
    this.everOpened = false;
    this.attempt = 0;
    this.set(EMPTY_LIVE);
  }

  private setStream(stream: StreamState): void {
    if (this.snap.stream !== stream) this.set({ ...this.snap, stream });
  }

  private closeSource(): void {
    if (!this.source) return;
    this.source.onopen = null;
    this.source.onmessage = null;
    this.source.onerror = null;
    this.source.close();
    this.source = null;
  }

  private open(): void {
    if (!this.running) return;
    this.closeSource();
    this.setStream(this.everOpened ? 'reconnecting' : 'connecting');
    const source = this.createSource(this.api.events.streamUrl());
    this.source = source;
    source.onopen = () => {
      const recovering = this.everOpened;
      this.everOpened = true;
      this.attempt = 0;
      this.setStream('open');
      if (recovering) void this.backfill(true);
    };
    source.onmessage = (msg) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(msg.data));
      } catch {
        return;
      }
      if (isAgentEvent(parsed)) this.ingest({ ...parsed, data: parsed.data ?? {} });
    };
    source.onerror = () => {
      if (source.readyState === CLOSED) {
        // The browser gave up (HTTP error, e.g. 401): find out why, then retry on our own schedule.
        this.closeSource();
        void this.checkAuth();
        this.scheduleReconnect();
      } else {
        this.setStream('reconnecting');
      }
    };
  }

  private scheduleReconnect(): void {
    if (!this.running || this.retryTimer) return;
    this.setStream('reconnecting');
    const delay = backoffDelay(this.attempt++);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, delay);
  }

  private reconnectNow(): void {
    if (!this.running) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.attempt = 0;
    this.open();
  }

  private async checkAuth(): Promise<void> {
    try {
      const auth = await this.api.auth.state();
      if (!auth.authenticated) {
        this.stop();
        this.onUnauthorized?.();
      }
    } catch {
      // Offline: the reconnect loop keeps trying.
    }
  }

  /** Initial history, or (after a reconnect) everything missed plus fresh agent/browser status. */
  private async backfill(missed: boolean): Promise<void> {
    try {
      if (!missed) {
        const events = await this.api.events.list({ limit: BACKFILL });
        this.addHistory(events);
        return;
      }
      const afterId = this.snap.events[0]?.id;
      const [events, state] = await Promise.all([
        afterId ? this.api.events.list({ afterId, limit: 200 }) : Promise.resolve([] as AgentEvent[]),
        this.api.state(),
      ]);
      this.hydrate({ agent: state.agent, browser: state.browser });
      for (const ev of [...events].sort((a, b) => a.id - b.id)) this.ingest(ev);
    } catch {
      // Non-fatal: the live stream still flows and the next reconnect retries.
    }
  }

  private readonly onVisibility = (): void => {
    if (document.visibilityState === 'hidden') {
      this.hiddenAt = this.now();
      return;
    }
    const hiddenFor = this.hiddenAt === null ? 0 : this.now() - this.hiddenAt;
    this.hiddenAt = null;
    if (hiddenFor > STALE_AFTER_HIDDEN_MS || this.snap.stream !== 'open') this.reconnectNow();
  };

  private readonly onOnline = (): void => {
    if (this.snap.stream !== 'open') this.reconnectNow();
  };
}

/** The app-wide store. Started by the authenticated shell, reset on sign-out. */
export const live = new LiveStore({ onUnauthorized: notifyUnauthorized });

/**
 * Subscribe to a slice of the live snapshot. The selector must return a value already in the snapshot
 * (or a primitive) — never a freshly built object — so React can compare it.
 */
export function useLive<T>(selector: (s: LiveSnapshot) => T): T {
  return useSyncExternalStore(
    live.subscribe,
    () => selector(live.getSnapshot()),
    () => selector(EMPTY_LIVE),
  );
}

/** Run `handler` for every new live event whose type is in `types` (latest handler, stable subscription). */
export function useLiveEvent(types: readonly string[], handler: (ev: AgentEvent) => void): void {
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  const key = types.join('|');
  useEffect(() => {
    const wanted = new Set(key.split('|'));
    return live.onEvent((ev) => {
      if (wanted.has(ev.type)) ref.current(ev);
    });
  }, [key]);
}
