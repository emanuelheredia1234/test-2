// Tiny HTTP helpers for the mock server: errors, body parsing and a path router.

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const notFound = (what = 'Not found') => new HttpError(404, 'not_found', what);
export const invalid = (message) => new HttpError(400, 'invalid', message);

export async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 60 * 1024 * 1024) throw new HttpError(413, 'too_large', 'Upload too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** JSON, urlencoded or multipart (as FormData) depending on the content type. */
export async function parseBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const type = req.headers['content-type'] ?? '';
  const raw = await readBody(req);
  if (!raw.length) return {};
  if (type.startsWith('multipart/form-data')) return new Response(raw, { headers: { 'content-type': type } }).formData();
  if (type.startsWith('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw invalid('Body is not valid JSON');
  }
}

export function createRouter() {
  const routes = [];
  return {
    add(method, path, handler) {
      const keys = [];
      const re = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)'))}$`);
      routes.push({ method, re, keys, handler });
    },
    match(method, pathname) {
      let pathMatched = false;
      for (const r of routes) {
        const m = r.re.exec(pathname);
        if (!m) continue;
        pathMatched = true;
        if (r.method !== method) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        return { handler: r.handler, params };
      }
      return pathMatched ? { methodNotAllowed: true } : null;
    },
  };
}

/** A plain (non-JSON) response a handler can return. */
export const raw = (status, headers, body) => ({ __raw: true, status, headers, body });
