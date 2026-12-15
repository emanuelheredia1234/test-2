import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { z } from 'zod';
import type { LiveClientMessage, LiveServerMessage } from '../../shared/api';
import { errorMessage, truncate } from '../util/misc';
import type { HttpContext } from './context';
import { sameOrigin } from './security';

const LIVE_PATH = '/ws/live';
const PING_MS = 30_000;
const MAX_BUFFERED_BYTES = 1024 * 1024;
/** Input queued behind a slow action (e.g. a navigation); pointer moves beyond this are dropped. */
const MAX_QUEUED_INPUT = 100;
const FORWARDED_EVENTS = new Set(['action', 'step', 'agent.status']);

const coord = z.number().finite().min(-10_000).max(10_000);
const modifiers = z.number().int().min(0).max(15).optional();

const clientMessage: z.ZodType<LiveClientMessage> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('control'), control: z.enum(['human', 'agent']) }),
  z.object({
    type: z.literal('mouse'),
    action: z.enum(['move', 'down', 'up', 'click', 'dblclick']),
    x: coord,
    y: coord,
    button: z.enum(['left', 'middle', 'right']).optional(),
    modifiers,
  }),
  z.object({ type: z.literal('wheel'), x: coord, y: coord, deltaX: coord, deltaY: coord }),
  z.object({ type: z.literal('key'), action: z.enum(['down', 'up', 'press']), key: z.string().min(1).max(40), code: z.string().max(40).optional(), modifiers }),
  z.object({ type: z.literal('text'), text: z.string().min(1).max(5000) }),
  z.object({ type: z.literal('nav'), action: z.enum(['goto', 'back', 'forward', 'reload']), url: z.string().max(4000).optional() }),
  z.object({ type: z.literal('tab'), action: z.enum(['switch', 'close', 'new']), id: z.string().max(40).optional(), url: z.string().max(4000).optional() }),
  z.object({ type: z.literal('refresh') }),
  z.object({ type: z.literal('quality'), quality: z.number().int().min(20).max(90) }),
]);

function reject(socket: Duplex, status: 401 | 403 | 404, reason: string): void {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/** Live view of the cloud browser: JPEG frames out, owner input in. Same-origin, cookie-authenticated. */
export function createLiveServer(ctx: HttpContext): {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  close(): void;
} {
  const { deps, log } = ctx;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  const attach = (ws: WebSocket): void => {
    let alive = true;
    let queued = 0;
    let chain: Promise<void> = Promise.resolve();

    const send = (msg: LiveServerMessage): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    };

    send({ type: 'status', status: deps.browser.status() });
    const detach = deps.browser.addViewer({
      onFrame(jpeg) {
        // Slow links skip frames instead of queueing them: the next frame supersedes this one anyway.
        if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
        ws.send(jpeg, { binary: true });
      },
      onStatus(status) {
        send({ type: 'status', status });
      },
    });
    const unsubscribe = deps.bus.subscribe((event) => {
      if (FORWARDED_EVENTS.has(event.type)) send({ type: 'event', event });
    });
    deps.browser.ensureStarted().catch((err: unknown) => {
      send({ type: 'error', message: `The browser could not start: ${truncate(errorMessage(err), 300)}` });
    });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        send({ type: 'error', message: 'Messages must be JSON' });
        return;
      }
      const result = clientMessage.safeParse(parsed);
      if (!result.success) {
        send({ type: 'error', message: 'Unrecognised live-view message' });
        return;
      }
      const msg = result.data;
      if (queued >= MAX_QUEUED_INPUT && (msg.type === 'wheel' || (msg.type === 'mouse' && msg.action === 'move'))) return;
      queued++;
      // Input is applied strictly in order (mouse down → move → up must not interleave).
      chain = chain.then(async () => {
        try {
          await deps.browser.handleViewerMessage(msg);
        } catch (err) {
          send({ type: 'error', message: truncate(errorMessage(err), 300) });
        } finally {
          queued--;
        }
      });
    });

    ws.on('pong', () => {
      alive = true;
    });
    const ping = setInterval(() => {
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      ws.ping();
    }, PING_MS);

    const close = () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1001, 'closing');
    };
    ctx.connections.add(close);
    const revokeOff = ctx.auth.onRevoke(() => ws.close(4001, 'signed out'));

    ws.on('error', (err) => log.debug('live socket error', errorMessage(err)));
    ws.on('close', () => {
      clearInterval(ping);
      detach();
      unsubscribe();
      revokeOff();
      ctx.connections.delete(close);
    });
  };

  return {
    handleUpgrade(req, socket, head) {
      socket.on('error', () => socket.destroy());
      const pathname = (req.url ?? '').split('?')[0];
      if (pathname !== LIVE_PATH) {
        reject(socket, 404, 'Not Found');
        return;
      }
      if (!sameOrigin(req, deps.config.publicBaseUrl, true)) {
        reject(socket, 403, 'Forbidden');
        return;
      }
      ctx.auth
        .session(req.headers.cookie)
        .then((session) => {
          if (!session) {
            reject(socket, 401, 'Unauthorized');
            return;
          }
          wss.handleUpgrade(req, socket, head, attach);
        })
        .catch((err: unknown) => {
          log.warn('live view upgrade failed', err);
          socket.destroy();
        });
    },
    close() {
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}
