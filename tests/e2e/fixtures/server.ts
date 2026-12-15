import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A tiny HTTP server for fixture sites on 127.0.0.1 (stand-ins for the owner's website and third-party sites).
 *
 * A site is a route table keyed by "METHOD /path" (exact path; a key ending in "/*" matches a prefix). To add a page,
 * add one entry to the site's `routes` object, e.g.  routes['GET /blog'] = page('Blog', '<h1>Blog</h1>');
 */

export interface FixtureRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  cookies: Record<string, string>;
  /** Raw body (urlencoded forms and JSON are small here). */
  body: string;
  /** urlencoded or JSON body as a flat string map. */
  form: Record<string, string>;
}

export interface FixtureResponse {
  status?: number;
  headers?: Record<string, string | string[]>;
  body?: string | Buffer;
}

export type FixtureHandler = (req: FixtureRequest) => FixtureResponse | Promise<FixtureResponse>;

export interface FixtureSite {
  name: string;
  routes: Record<string, FixtureHandler>;
}

export interface RunningSite<S extends FixtureSite = FixtureSite> {
  site: S;
  /** e.g. http://127.0.0.1:41234 */
  origin: string;
  url(path?: string): string;
  /** Every request seen, oldest first ("GET /pricing"). */
  hits: string[];
  close(): Promise<void>;
}

// ── response helpers

export function html(body: string, status = 200, headers: Record<string, string | string[]> = {}): FixtureResponse {
  return { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers }, body };
}

export function json(value: unknown, status = 200): FixtureResponse {
  return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) };
}

export function redirect(location: string, headers: Record<string, string | string[]> = {}, status = 303): FixtureResponse {
  return { status, headers: { location, ...headers }, body: '' };
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function parseForm(body: string, contentType: string | undefined): Record<string, string> {
  if (!body) return {};
  if ((contentType ?? '').includes('application/json')) {
    try {
      const v = JSON.parse(body) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)]));
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(body));
}

function findRoute(site: FixtureSite, method: string, path: string): FixtureHandler | undefined {
  const exact = site.routes[`${method} ${path}`];
  if (exact) return exact;
  const prefix = Object.keys(site.routes)
    .filter((k) => k.endsWith('/*') && k.startsWith(`${method} `) && path.startsWith(k.slice(method.length + 1, -1)))
    .sort((a, b) => b.length - a.length)[0];
  return prefix ? site.routes[prefix] : undefined;
}

export function startSite<S extends FixtureSite>(site: S): Promise<RunningSite<S>> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://fixture');
        const method = req.method ?? 'GET';
        hits.push(`${method} ${url.pathname}`);
        const body = Buffer.concat(chunks).toString('utf8');
        const request: FixtureRequest = {
          method,
          path: url.pathname,
          query: url.searchParams,
          headers: req.headers,
          cookies: parseCookies(req.headers.cookie),
          body,
          form: parseForm(body, req.headers['content-type']),
        };
        let out: FixtureResponse;
        try {
          const handler = findRoute(site, method, url.pathname) ?? (method === 'HEAD' ? findRoute(site, 'GET', url.pathname) : undefined);
          out = handler ? await handler(request) : html('<!doctype html><title>Not found</title><h1>Not found</h1>', 404);
        } catch (err) {
          out = { status: 500, headers: { 'content-type': 'text/plain' }, body: `fixture error: ${String(err)}` };
        }
        res.writeHead(out.status ?? 200, out.headers ?? {});
        res.end(method === 'HEAD' ? undefined : out.body);
      })();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      const origin = `http://127.0.0.1:${port}`;
      resolve({
        site,
        origin,
        hits,
        url: (path = '/') => `${origin}${path}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
