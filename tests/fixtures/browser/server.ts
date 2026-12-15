import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES = path.dirname(fileURLToPath(import.meta.url));

export interface FixtureServers {
  /** http://127.0.0.1:<port> — the allowed test origin. */
  base: string;
  port: number;
  /** http://127.0.0.2:<port> — a private address the guard must refuse; it serves "SECRET". */
  privateBase: string;
  close(): Promise<void>;
}

function listen(server: http.Server, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve((server.address() as AddressInfo).port));
  });
}

const page = (res: http.ServerResponse, status: number, html: string, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(html);
};

/** Fixture pages on 127.0.0.1 (plus `localhost` for a cross-site frame) and a "private" server on 127.0.0.2. */
export async function startFixtureServers(): Promise<FixtureServers> {
  let port = 0;
  let privatePort = 0;
  const main = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    const file = /^\/([\w-]+\.html)$/.exec(url.pathname)?.[1];
    if (file) {
      try {
        return page(res, 200, readFileSync(path.join(FIXTURES, file), 'utf8').replaceAll('__PORT__', String(port)));
      } catch {
        return page(res, 404, '<title>Missing</title><h1>No such fixture</h1>');
      }
    }
    switch (url.pathname) {
      case '/echo': {
        let body = '';
        req.on('data', (c: Buffer) => (body += c.toString('utf8')));
        req.on('end', () => {
          const f = new URLSearchParams(body);
          page(
            res,
            200,
            `<title>Submitted</title><main><p id="out">email=${f.get('email')} country=${f.get('country')} message=${f.get('message')} agree=${f.get('agree')} password-length=${(f.get('password') ?? '').length}</p></main>`,
          );
        });
        return;
      }
      case '/download':
        res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="report.csv"' });
        return res.end('name,score\nada,42\n');
      case '/go-private':
        res.writeHead(302, { location: `http://127.0.0.2:${privatePort}/secret` });
        return res.end();
      case '/set-cookie':
        return page(res, 200, '<title>Cookie set</title><p>cookie stored</p>', { 'set-cookie': 'rm_test=abc123; Max-Age=3600; Path=/; HttpOnly' });
      case '/show-cookie':
        return page(res, 200, `<title>Cookie</title><p id="out">cookie=${req.headers.cookie ?? 'none'}</p>`);
      case '/challenge':
        return page(res, 403, '<title>Just a moment...</title><p>Verify you are human by completing the action below.</p>');
      case '/modal':
        return page(res, 200, '<title>Modal</title><main><p>Behind</p></main><div role="dialog" aria-modal="true"><p>Subscribe to our newsletter</p><button>No thanks</button></div>');
      case '/missing':
        return page(res, 404, '<title>Not here</title><h1>404 - nothing here</h1>');
      default:
        return page(res, 404, '<title>Not found</title><h1>Not found</h1>');
    }
  });
  const secret = http.createServer((_req, res) => page(res, 200, '<title>Intranet</title><h1>SECRET intranet data</h1>'));
  port = await listen(main, '127.0.0.1');
  privatePort = await listen(secret, '127.0.0.2');
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    privateBase: `http://127.0.0.2:${privatePort}`,
    close: async () => {
      main.closeAllConnections();
      secret.closeAllConnections();
      await Promise.all([new Promise((r) => main.close(r)), new Promise((r) => secret.close(r))]);
    },
  };
}

/** Width and height from a JPEG's SOF marker. */
export function jpegSize(buf: Buffer): { width: number; height: number } | null {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1]!;
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc3) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}

export const until = async (fn: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};
