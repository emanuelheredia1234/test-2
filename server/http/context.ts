import type { Request } from 'express';
import type { Deps, RequestInfo } from '../deps';
import type { Logger } from '../util/log';
import type { AuthService } from './auth';

/** What every route module needs. */
export interface HttpContext {
  deps: Deps;
  log: Logger;
  auth: AuthService;
  /** Long-lived connections (SSE streams, live-view sockets) register a closer here; server close() calls them. */
  connections: Set<() => void>;
}

/** Visitor details handed to the marketing service. Query values are flattened, capped and never parsed further. */
export function requestInfo(req: Request): RequestInfo {
  const query: Record<string, string> = {};
  let count = 0;
  for (const [key, raw] of Object.entries(req.query as Record<string, unknown>)) {
    if (count >= 30 || key.length > 64) continue;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value !== 'string') continue;
    query[key] = value.slice(0, 500);
    count++;
  }
  return {
    ip: req.ip ?? req.socket.remoteAddress ?? '',
    userAgent: (req.get('user-agent') ?? '').slice(0, 500),
    referrer: (req.get('referer') ?? '').slice(0, 500),
    query,
  };
}
