import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { LiveClientMessage } from '../../../../shared/api';
import { api } from '../../lib/api';
import { createFrameSink } from '../../lib/frames';
import { live } from '../../lib/live';
import { LiveSocket, type LiveSocketState } from '../../lib/liveSocket';
import { toast } from '../../lib/toast';

export interface LiveStream {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  /** Decoded frame size (the canvas' backing store); null until the first frame. */
  frame: { width: number; height: number } | null;
  state: LiveSocketState;
  /** When the next reconnect attempt happens (ms epoch), while reconnecting. */
  retryAt: number | null;
  send: (msg: LiveClientMessage) => boolean;
  retryNow: () => void;
}

/** Picks a starting JPEG quality for the connection: lower on phones and data-saver links. */
export function initialQuality(): number {
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (conn?.saveData || conn?.effectiveType === '2g' || conn?.effectiveType === 'slow-2g') return 30;
  if (conn?.effectiveType === '3g') return 40;
  return window.matchMedia('(max-width: 640px)').matches ? 50 : 65;
}

/**
 * Streams /ws/live into a canvas: frames are decoded newest-first (old ones are dropped on slow devices), status
 * and agent events feed the live store, and the socket reconnects with backoff.
 */
export function useLiveStream(): LiveStream {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const socketRef = useRef<LiveSocket | null>(null);
  const [frame, setFrame] = useState<{ width: number; height: number } | null>(null);
  const [state, setState] = useState<LiveSocketState>('connecting');
  const [retryAt, setRetryAt] = useState<number | null>(null);

  useEffect(() => {
    const sink = createFrameSink(
      () => canvasRef.current,
      (size) => setFrame((prev) => (prev && prev.width === size.width && prev.height === size.height ? prev : size)),
    );
    const socket = new LiveSocket({
      mode: 'stream',
      quality: initialQuality(),
      onFrame: (jpeg) => sink.push(jpeg),
      onStatus: (status) => live.setBrowser(status),
      onEvent: (event) => live.ingest(event),
      onServerError: (message) => toast.error(message),
      onState: (s, at) => {
        setState(s);
        setRetryAt(at);
      },
      checkAuth: async () => {
        try {
          const auth = await api.auth.state();
          if (!auth.authenticated) {
            // Any protected call now answers 401 and flips the app to the sign-in screen.
            await api.browser.status().catch(() => undefined);
          }
          return auth.authenticated;
        } catch {
          return true; // offline: keep retrying
        }
      },
    });
    socketRef.current = socket;
    socket.start();
    return () => {
      socket.stop();
      sink.dispose();
      socketRef.current = null;
    };
  }, []);

  const send = useCallback((msg: LiveClientMessage) => socketRef.current?.send(msg) ?? false, []);
  const retryNow = useCallback(() => socketRef.current?.retryNow(), []);

  return { canvasRef, frame, state, retryAt, send, retryNow };
}
