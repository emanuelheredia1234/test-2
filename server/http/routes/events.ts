import { Router } from 'express';
import type { AgentEvent } from '../../../shared/types';
import type { HttpContext } from '../context';
import { queryInt, queryString } from '../validate';

const PING_MS = 20_000;
const REPLAY_LIMIT = 200;
/** A client this far behind is dropped; it reconnects with Last-Event-ID and catches up from the database. */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

function frame(event: AgentEvent): string {
  return `${event.id > 0 ? `id: ${event.id}\n` : ''}data: ${JSON.stringify(event)}\n\n`;
}

/** /api/events (history) and /api/events/stream (SSE). */
export function eventRoutes(ctx: HttpContext): Router {
  const { deps } = ctx;
  const router = Router();

  router.get('/events', async (req, res) => {
    res.json(
      await deps.repos.events.list({
        afterId: queryInt(req, 'afterId', { min: 0, max: Number.MAX_SAFE_INTEGER }),
        beforeId: queryInt(req, 'beforeId', { min: 0, max: Number.MAX_SAFE_INTEGER }),
        campaignId: queryString(req, 'campaignId', 64),
        limit: queryInt(req, 'limit', { min: 1, max: 500 }),
      }),
    );
  });

  router.get('/events/stream', async (req, res) => {
    const lastId = Number.parseInt(req.get('last-event-id') ?? queryString(req, 'lastEventId', 20) ?? '', 10);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');

    let closed = false;
    let replaying = Number.isFinite(lastId) && lastId > 0;
    const held: AgentEvent[] = [];

    const close = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      clearInterval(ping);
      ctx.connections.delete(close);
      revokeOff();
      res.end();
    };
    const write = (chunk: string) => {
      if (closed) return;
      res.write(chunk);
      if (res.writableLength > MAX_BUFFERED_BYTES) close();
    };

    const unsubscribe = deps.bus.subscribe((event) => {
      if (replaying) held.push(event);
      else write(frame(event));
    });
    const ping = setInterval(() => write(': ping\n\n'), PING_MS);
    ctx.connections.add(close);
    const revokeOff = ctx.auth.onRevoke(close);
    res.on('close', close);
    res.on('error', close);

    if (replaying) {
      let newest = lastId;
      try {
        const missed = await deps.repos.events.list({ afterId: lastId, limit: REPLAY_LIMIT });
        for (const event of missed.reverse()) {
          write(frame(event));
          newest = Math.max(newest, event.id);
        }
      } catch (err) {
        ctx.log.warn('event replay failed', err);
      }
      replaying = false;
      for (const event of held) if (event.id === 0 || event.id > newest) write(frame(event));
      held.length = 0;
    }
  });

  return router;
}
