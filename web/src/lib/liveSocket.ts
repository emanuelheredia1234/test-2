import type { LiveClientMessage, LiveServerMessage } from '../../../shared/api';
import type { AgentEvent, BrowserStatus } from '../../../shared/types';
import { backoffDelay } from './backoff';

export type LiveSocketState = 'connecting' | 'open' | 'reconnecting' | 'paused' | 'closed';

type SocketLike = Pick<WebSocket, 'send' | 'close' | 'readyState' | 'binaryType'> & {
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onclose: ((ev: CloseEvent) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
};

export interface LiveSocketOptions {
  /** 'stream' keeps the socket open; 'snapshot' takes one frame, closes, and reconnects after `snapshotEveryMs()`. */
  mode: 'stream' | 'snapshot';
  quality: number;
  snapshotEveryMs?: () => number;
  onFrame: (jpeg: Blob) => void;
  onStatus?: (status: BrowserStatus) => void;
  onEvent?: (event: AgentEvent) => void;
  onServerError?: (message: string) => void;
  onState?: (state: LiveSocketState, retryAt: number | null) => void;
  /** Called after repeated failures to connect; resolves true when the session is still valid. */
  checkAuth?: () => Promise<boolean>;
  url?: string;
  createSocket?: (url: string) => SocketLike;
  /** Close the stream after this long in a background tab (saves data and server work). */
  hiddenGraceMs?: number;
}

const CONNECTING = 0;
const OPEN = 1;

export function liveSocketUrl(loc: Pick<Location, 'protocol' | 'host'> = window.location): string {
  return `${loc.protocol === 'https:' ? 'wss:' : 'ws:'}//${loc.host}/ws/live`;
}

function parseServerMessage(raw: string): LiveServerMessage | null {
  try {
    const msg = JSON.parse(raw) as unknown;
    if (typeof msg !== 'object' || msg === null) return null;
    const type = (msg as { type?: unknown }).type;
    return type === 'status' || type === 'event' || type === 'error' ? (msg as LiveServerMessage) : null;
  } catch {
    return null;
  }
}

/**
 * Client for /ws/live: binary JPEG frames + JSON status/events, reconnect with backoff, pause while the tab
 * is hidden. Frames are handed over as Blobs; decoding/drawing is the caller's job.
 */
export class LiveSocket {
  private socket: SocketLike | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private failuresSinceOpen = 0;
  private active = false;
  private paused = false;
  private gotFrame = false;
  private everFramed = false;
  private state: LiveSocketState = 'closed';
  private quality: number;

  constructor(private readonly opts: LiveSocketOptions) {
    this.quality = opts.quality;
  }

  get currentState(): LiveSocketState {
    return this.state;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
    if (typeof window !== 'undefined') window.addEventListener('online', this.onOnline);
    this.connect();
  }

  stop(): void {
    this.active = false;
    this.clearTimers();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
    if (typeof window !== 'undefined') window.removeEventListener('online', this.onOnline);
    this.dropSocket();
    this.setState('closed', null);
  }

  /** Send a message if connected; returns false when it could not be sent. */
  send(msg: LiveClientMessage): boolean {
    if (!this.socket || this.socket.readyState !== OPEN) return false;
    try {
      this.socket.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  setQuality(quality: number): void {
    this.quality = Math.round(Math.min(90, Math.max(20, quality)));
    this.send({ type: 'quality', quality: this.quality });
  }

  /** Reconnect immediately (e.g. the owner tapped "retry"). */
  retryNow(): void {
    if (!this.active) return;
    this.clearTimers();
    this.attempt = 0;
    this.paused = false;
    this.connect();
  }

  private setState(state: LiveSocketState, retryAt: number | null): void {
    this.state = state;
    this.opts.onState?.(state, retryAt);
  }

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    this.timer = null;
    this.hiddenTimer = null;
  }

  private dropSocket(): void {
    const s = this.socket;
    if (!s) return;
    this.socket = null;
    s.onopen = null;
    s.onmessage = null;
    s.onclose = null;
    s.onerror = null;
    const close = () => {
      try {
        s.close();
      } catch {
        // already closed
      }
    };
    // Closing a socket that is still connecting makes the browser log a warning ("closed before the connection is
    // established"); let it finish connecting, then close it at once. It no longer reaches this client either way.
    if (s.readyState === CONNECTING) s.onopen = close;
    else close();
  }

  private connect(): void {
    if (!this.active || this.paused) return;
    this.dropSocket();
    this.gotFrame = false;
    // A thumbnail re-fetching its next snapshot is not "connecting" from the owner's point of view.
    if (!(this.opts.mode === 'snapshot' && this.everFramed && this.state === 'open')) {
      this.setState(this.attempt === 0 && this.state !== 'reconnecting' ? 'connecting' : 'reconnecting', null);
    }
    const url = this.opts.url ?? liveSocketUrl();
    let socket: SocketLike;
    try {
      socket = this.opts.createSocket ? this.opts.createSocket(url) : new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    socket.binaryType = 'blob';
    this.socket = socket;
    socket.onopen = () => {
      this.attempt = 0;
      this.failuresSinceOpen = 0;
      this.setState('open', null);
      this.send({ type: 'quality', quality: this.quality });
      this.send({ type: 'refresh' });
    };
    socket.onmessage = (ev) => this.onMessage(ev);
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.opts.mode === 'snapshot' && this.gotFrame) this.scheduleSnapshot();
      else this.scheduleReconnect();
    };
    socket.onerror = () => {
      // onclose always follows; reconnect is handled there.
    };
  }

  private onMessage(ev: MessageEvent): void {
    if (typeof ev.data === 'string') {
      const msg = parseServerMessage(ev.data);
      if (!msg) return;
      if (msg.type === 'status') this.opts.onStatus?.(msg.status);
      else if (msg.type === 'event') this.opts.onEvent?.(msg.event);
      else this.opts.onServerError?.(msg.message);
      return;
    }
    const blob = ev.data instanceof Blob ? ev.data : new Blob([ev.data as ArrayBuffer], { type: 'image/jpeg' });
    this.gotFrame = true;
    this.everFramed = true;
    this.opts.onFrame(blob.type ? blob : new Blob([blob], { type: 'image/jpeg' }));
    if (this.opts.mode === 'snapshot') {
      // One frame is all a thumbnail needs; closing stops the server's screencast for us.
      const s = this.socket;
      this.dropSocket();
      if (s) this.scheduleSnapshot();
    }
  }

  private scheduleSnapshot(): void {
    if (!this.active) return;
    const wait = this.opts.snapshotEveryMs?.() ?? 10_000;
    this.setState('open', null);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, wait);
  }

  private scheduleReconnect(): void {
    if (!this.active || this.paused || this.timer) return;
    this.failuresSinceOpen++;
    const delay = backoffDelay(this.attempt++);
    this.setState('reconnecting', Date.now() + delay);
    if (this.failuresSinceOpen === 2 && this.opts.checkAuth) {
      void this.opts.checkAuth().then((ok) => {
        if (!ok) this.stop();
      });
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }

  private readonly onVisibility = (): void => {
    if (!this.active) return;
    if (document.visibilityState === 'hidden') {
      if (this.hiddenTimer) return;
      this.hiddenTimer = setTimeout(() => {
        this.hiddenTimer = null;
        this.paused = true;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.dropSocket();
        this.setState('paused', null);
      }, this.opts.hiddenGraceMs ?? 15_000);
      return;
    }
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    this.hiddenTimer = null;
    if (this.paused) {
      this.paused = false;
      this.attempt = 0;
      this.connect();
    }
  };

  private readonly onOnline = (): void => {
    if (this.state === 'reconnecting') this.retryNow();
  };
}
