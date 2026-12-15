import type { SettingsStore } from '../settings';
import { hostMatches, truncate } from '../util/misc';
import { normalizeUrl, safeFetch, UnsafeUrlError } from '../util/net';
import {
  baseMime,
  DOCX_MIME,
  extensionOf,
  extractDocument,
  isPdf,
  isZip,
  looksLikeHtml,
  looksTextual,
  type DocumentKind,
  type ExtractedDocument,
} from './extract';

/** Network access used by research and ingest. Tests inject a fake; production uses safeFetch. */
export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** Honest user agent: we identify ourselves instead of pretending to be a browser. */
export const USER_AGENT = 'RainmakerBot/1.0';
const ACCEPT = 'text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.8,*/*;q=0.5';

/** safeFetch (public addresses only, every redirect re-checked) honouring the owner's blocked domains. */
export function createDefaultFetcher(settings: SettingsStore): Fetcher {
  return async (url, init) => {
    const { blockedDomains } = await settings.get();
    return safeFetch(url, { ...init, policy: { blockedDomains } });
  };
}

/** A fetch failed: HTTP error status, timeout, network failure, unsupported or oversized content. */
export class FetchError extends Error {
  constructor(
    message: string,
    public readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'FetchError';
  }
}

export interface FetchOptions {
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
  /** The owner's blocked domains (suffix match), enforced whatever fetcher is used. */
  blockedDomains?: string[];
}

export interface RawResponse {
  /** Final URL after redirects. */
  url: string;
  status: number;
  contentType: string;
  data: Buffer;
  /** The body was longer than maxBytes and was cut. */
  overflow: boolean;
}

export interface FetchedDocument extends ExtractedDocument {
  /** Final URL after redirects. */
  url: string;
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' ? reason : 'aborted');
  err.name = 'AbortError';
  return err;
}

/** Reject as soon as `signal` aborts, even when the wrapped promise ignores it (a misbehaving fetcher). */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** Validated absolute http(s) URL; throws for other schemes and blocked domains. */
export function checkFetchUrl(rawUrl: string, blockedDomains: string[] = []): string {
  const url = normalizeUrl(rawUrl);
  if (!url) throw new FetchError(`Not a web address that can be fetched: "${truncate(rawUrl, 200)}" (only http and https links work)`);
  const host = new URL(url).hostname.toLowerCase();
  if (blockedDomains.some((domain) => hostMatches(host, domain))) {
    throw new UnsafeUrlError(`${host} is on the owner's blocked-domain list`);
  }
  return url;
}

function httpErrorMessage(status: number, url: string): string {
  if (status === 401 || status === 403) {
    return `HTTP ${status}: ${url} refused the request (it may need a sign-in or block automated readers); try opening it in the browser`;
  }
  if (status === 404 || status === 410) return `HTTP ${status}: no page at ${url}`;
  if (status === 429) return `HTTP 429: ${url} is limiting requests; try again later`;
  if (status >= 500) return `HTTP ${status}: the server of ${url} had an error; try again later`;
  return `HTTP ${status} from ${url}`;
}

function networkErrorMessage(err: unknown): string {
  const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
  const code = cause && typeof cause === 'object' && 'code' in cause ? String((cause as { code: unknown }).code) : '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'the domain could not be found';
  if (code === 'ECONNREFUSED') return 'the connection was refused';
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return 'the connection was reset';
  if (code === 'UND_ERR_CONNECT_TIMEOUT') return 'the connection timed out';
  if (/CERT|SSL|TLS/i.test(code)) return 'the site has an invalid security certificate';
  if (cause instanceof Error && cause.message) return cause.message;
  return err instanceof Error ? err.message : 'network error';
}

async function readBody(res: Response, maxBytes: number, signal: AbortSignal): Promise<{ data: Buffer; overflow: boolean }> {
  if (!res.body) return { data: Buffer.alloc(0), overflow: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let overflow = false;
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - size));
        size = maxBytes;
        overflow = true;
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
    finished = !overflow;
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
  }
  return { data: Buffer.concat(chunks, size), overflow };
}

/** GET a URL with a hard timeout (covering the body) and a byte cap. Non-2xx statuses throw FetchError. */
export async function fetchRaw(fetcher: Fetcher, rawUrl: string, opts: FetchOptions): Promise<RawResponse> {
  const url = checkFetchUrl(rawUrl, opts.blockedDomains);
  if (opts.signal?.aborted) throw abortReason(opts.signal);
  const ctrl = new AbortController();
  const timeout = new FetchError(`Timed out after ${Math.round(opts.timeoutMs / 1000)} s loading ${url}`);
  const timer = setTimeout(() => ctrl.abort(timeout), opts.timeoutMs);
  const onAbort = () => ctrl.abort(opts.signal?.reason);
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const init: RequestInit = { headers: { 'User-Agent': USER_AGENT, Accept: ACCEPT }, redirect: 'follow', signal: ctrl.signal };
    const res = await abortable(fetcher(url, init), ctrl.signal);
    const finalUrl = res.url || url;
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new FetchError(httpErrorMessage(res.status, finalUrl), res.status);
    }
    const { data, overflow } = await readBody(res, opts.maxBytes, ctrl.signal);
    return { url: finalUrl, status: res.status, contentType: res.headers.get('content-type') ?? '', data, overflow };
  } catch (err) {
    if (opts.signal?.aborted) throw abortReason(opts.signal);
    if (ctrl.signal.aborted && ctrl.signal.reason === timeout) throw timeout;
    if (err instanceof FetchError || err instanceof UnsafeUrlError) throw err;
    throw new FetchError(`Could not load ${url}: ${networkErrorMessage(err)}`);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

/** What a fetched body is, judged by its bytes first and its Content-Type second; null = unsupported. */
export function webDocumentKind(contentType: string, url: string, data: Uint8Array): DocumentKind | null {
  if (isPdf(data)) return 'pdf';
  const mime = baseMime(contentType);
  if (isZip(data)) return mime === DOCX_MIME || extensionOf(new URL(url).pathname) === 'docx' ? 'docx' : null;
  if (!looksTextual(data)) return null;
  if (mime === 'text/html' || mime === 'application/xhtml+xml' || looksLikeHtml(data)) return 'html';
  if (!mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream' || mime.startsWith('text/')) return 'text';
  if (/^application\/([\w.-]+\+)?(json|xml)$/.test(mime)) return 'text';
  return null;
}

function fallbackTitle(url: string): string {
  const u = new URL(url);
  const last = u.pathname.split('/').filter(Boolean).pop();
  if (!last) return u.hostname;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

async function toDocument(raw: RawResponse, maxChars: number): Promise<FetchedDocument> {
  const kind = webDocumentKind(raw.contentType, raw.url, raw.data);
  if (!kind) {
    const type = baseMime(raw.contentType) || 'this content';
    throw new FetchError(`Cannot read ${type} from ${raw.url}: only web pages, PDF, Word (.docx) and text documents can be read without the browser`);
  }
  if (raw.overflow && (kind === 'pdf' || kind === 'docx')) {
    throw new FetchError(`The document at ${raw.url} is too large to read (over ${Math.round(raw.data.length / 1024 / 1024)} MB)`);
  }
  const doc = await extractDocument({ kind, data: raw.data, contentType: raw.contentType, url: raw.url, truncatedBytes: raw.overflow, maxChars });
  return { ...doc, url: raw.url, title: doc.title || fallbackTitle(raw.url), truncated: doc.truncated || raw.overflow };
}

/** Fetch a URL and extract its readable text (HTML, PDF, DOCX or plain text). Follows one meta-refresh stub. */
export async function fetchDocument(fetcher: Fetcher, rawUrl: string, opts: FetchOptions & { maxChars: number }): Promise<FetchedDocument> {
  const first = await toDocument(await fetchRaw(fetcher, rawUrl, opts), opts.maxChars);
  if (!first.refreshUrl || first.refreshUrl === first.url || first.text.length >= 200) return first;
  return toDocument(await fetchRaw(fetcher, first.refreshUrl, opts), opts.maxChars);
}
