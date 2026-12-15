import type { IncomingMessage } from 'node:http';
import type { RequestHandler } from 'express';
import { CSRF_HEADER, CSRF_VALUE } from '../../shared/api';
import { forbidden, tooMany } from '../util/errors';
import { RateLimiter } from './ratelimit';

const DASHBOARD_CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob: https:",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self' ws: wss:",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
].join('; ');

/**
 * Headers for the dashboard and its API. No X-Frame-Options on purpose: Replit's preview embeds the app, and
 * the SameSite=Lax session cookie already keeps framed pages signed out.
 */
export const dashboardHeaders: RequestHandler = (_req, res, next) => {
  res.setHeader('Content-Security-Policy', DASHBOARD_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
};

function firstHeader(value: string | string[] | undefined): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  const first = v?.split(',')[0]?.trim().toLowerCase();
  return first ? first : null;
}

/**
 * true when the request's Origin header (if any) names this app: the Host header, the proxy's
 * X-Forwarded-Host, or the configured public origin. `requireOrigin` rejects requests without one.
 */
export function sameOrigin(req: IncomingMessage, publicBaseUrl: string | null, requireOrigin: boolean): boolean {
  const origin = firstHeader(req.headers.origin);
  if (!origin) return !requireOrigin;
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false; // includes the opaque "null" origin of sandboxed landing pages
  }
  const allowed = new Set<string>();
  const direct = firstHeader(req.headers.host);
  const forwarded = firstHeader(req.headers['x-forwarded-host']);
  if (direct) allowed.add(direct);
  if (forwarded) allowed.add(forwarded);
  if (publicBaseUrl) {
    try {
      allowed.add(new URL(publicBaseUrl).host.toLowerCase());
    } catch {
      /* ignore an unparsable configured origin */
    }
  }
  return allowed.has(host);
}

/** Every state-changing /api request must carry the custom header and, when present, a same-origin Origin. */
export function csrfGuard(publicBaseUrl: () => string | null): RequestHandler {
  return (req, _res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    if (req.get(CSRF_HEADER) !== CSRF_VALUE) {
      return next(forbidden(`Missing ${CSRF_HEADER}: ${CSRF_VALUE} header`));
    }
    if (!sameOrigin(req, publicBaseUrl(), false)) return next(forbidden('Cross-origin request refused'));
    next();
  };
}

/** Per-IP request limit for a public route. */
export function ipLimit(bucket: string, perMinute: number): RequestHandler {
  const limiter = new RateLimiter(60_000, perMinute);
  return (req, res, next) => {
    const key = `${bucket}:${req.ip ?? 'unknown'}`;
    if (limiter.hit(key)) return next();
    res.setHeader('Retry-After', String(limiter.retryAfter(key)));
    next(tooMany());
  };
}
