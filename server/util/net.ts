import dns from 'node:dns/promises';
import type { LookupAddress, LookupOptions } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pipeline, Readable } from 'node:stream';
import zlib from 'node:zlib';

/**
 * Network safety helpers. The agent opens arbitrary URLs found on the web, so every URL it fetches or navigates to
 * is checked here first: only http(s), and never loopback / private / link-local / metadata addresses (SSRF guard).
 */

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => (acc << 8) + (Number(part) & 255), 0) >>> 0;
}

function inRange(ip: number, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ip & mask) === (ipv4ToInt(base) & mask);
}

const PRIVATE_V4: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
];

function isPrivateV4(n: number): boolean {
  return PRIVATE_V4.some(([base, bits]) => inRange(n >>> 0, base, bits));
}

/** The eight 16-bit groups of an IPv6 address (any notation, embedded IPv4 tail and zone id allowed); null if invalid. */
function ipv6Groups(address: string): number[] | null {
  let a = address.toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (tail) {
    if (!tail[1] || !tail[2] || !net.isIPv4(tail[2])) return null;
    const n = ipv4ToInt(tail[2]);
    a = `${tail[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const parse = (s: string | undefined): number[] | null => {
    if (!s) return [];
    const out: number[] = [];
    for (const g of s.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !rest) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  if (head.length + rest.length > 7) return null;
  return [...head, ...new Array<number>(8 - head.length - rest.length).fill(0), ...rest];
}

function isPrivateV6(g: number[]): boolean {
  const v4 = (hi: number, lo: number) => ((hi << 16) | lo) >>> 0;
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // ::/96 (unspecified, loopback, IPv4-compatible), ::ffff:0:0/96 (IPv4-mapped), ::ffff:0:0:0/96 (IPv4-translated)
  if (zeros(0, 5) && (g[5] === 0 || g[5] === 0xffff)) return isPrivateV4(v4(g[6]!, g[7]!)) || (g[5] === 0 && g[6] === 0);
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) return isPrivateV4(v4(g[6]!, g[7]!));
  if (g[0] === 0x64 && g[1] === 0xff9b) return g[2] !== 0 || isPrivateV4(v4(g[6]!, g[7]!)); // NAT64 (64:ff9b::/96, local-use /48)
  if (g[0] === 0x2002) return isPrivateV4(v4(g[1]!, g[2]!)); // 6to4 embeds the IPv4 address
  if (g[0] === 0x2001 && g[1] === 0) return isPrivateV4(~v4(g[6]!, g[7]!) >>> 0); // Teredo client (inverted IPv4)
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
  if (g[0] === 0x100 && zeros(1, 4)) return true; // discard-only 100::/64
  const first = g[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true; // link-local fe80::/10, site-local fec0::/10
  if ((first & 0xff00) === 0xff00) return true; // multicast
  return false;
}

export function isPrivateAddress(address: string): boolean {
  const a = address.trim().replace(/^\[|\]$/g, '');
  if (net.isIPv4(a)) return isPrivateV4(ipv4ToInt(a));
  if (net.isIPv6(a)) {
    // Compare numerically, never by spelling: URL parsing rewrites [::ffff:127.0.0.1] as [::ffff:7f00:1].
    const groups = ipv6Groups(a);
    return groups ? isPrivateV6(groups) : true;
  }
  return true; // not an IP at all: treat as unsafe
}

/** Add a scheme to bare input such as "example.com/pricing". Returns null when it cannot be a web URL. */
export function normalizeUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname.includes('.') && u.hostname !== 'localhost') return null;
    return u.toString();
  } catch {
    return null;
  }
}

export interface UrlPolicy {
  /** Hostnames that are always allowed (the app's own origin in local development). */
  allowHosts?: string[];
  /** Hostname suffixes the owner blocked. */
  blockedDomains?: string[];
  /** Name resolution (default: the system resolver). The same resolver answers the check and the connection. */
  resolve?: Resolver;
}

/** Resolves a host name to all of its addresses. */
export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;
const systemResolve: Resolver = (host) => dns.lookup(host, { all: true, verbatim: true });

/**
 * Throws UnsafeUrlError unless `rawUrl` is an http(s) URL whose host resolves only to public addresses
 * and is not on the owner's block list. Returns the parsed URL.
 */
export async function assertPublicUrl(rawUrl: string, policy: UrlPolicy = {}): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError(`Not a valid URL: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UnsafeUrlError(`Only http and https URLs can be opened (got ${url.protocol})`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  for (const blocked of policy.blockedDomains ?? []) {
    const d = blocked.toLowerCase().trim().replace(/^\*\./, '');
    if (d && (host === d || host.endsWith(`.${d}`))) {
      throw new UnsafeUrlError(`${host} is on the owner's blocked-domain list`);
    }
  }
  if ((policy.allowHosts ?? []).some((h) => h.toLowerCase() === host)) return url;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new UnsafeUrlError(`${host} is a private host and cannot be opened`);
  }
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new UnsafeUrlError(`${host} is a private address and cannot be opened`);
    return url;
  }
  let addresses: { address: string }[];
  try {
    addresses = await (policy.resolve ?? systemResolve)(host);
  } catch {
    // Unresolvable here (some sandboxes resolve only through a proxy). Let the caller's request fail on its own.
    return url;
  }
  if (addresses.some((a) => isPrivateAddress(a.address))) {
    throw new UnsafeUrlError(`${host} resolves to a private address and cannot be opened`);
  }
  return url;
}

/**
 * A socket `lookup` that resolves the host itself, refuses private answers (unless the host is explicitly allowed)
 * and hands the socket exactly the addresses it checked, so a DNS answer cannot change between check and connect.
 */
export function guardedLookup(policy: UrlPolicy = {}): net.LookupFunction {
  const resolve = policy.resolve ?? systemResolve;
  return (hostname: string, options: LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) => {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const allowed = (policy.allowHosts ?? []).some((h) => h.toLowerCase() === host);
    const family = options.family === 4 || options.family === 'IPv4' ? 4 : options.family === 6 || options.family === 'IPv6' ? 6 : 0;
    resolve(host)
      .then((all) => {
        const list = family ? all.filter((a) => a.family === family) : all;
        const first = list[0];
        if (!first) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', hostname: host });
        const bad = allowed ? undefined : all.find((a) => isPrivateAddress(a.address));
        if (bad) throw new UnsafeUrlError(`${host} resolves to the private address ${bad.address} and cannot be opened`);
        if (options.all) callback(null, list.map((a) => ({ address: a.address, family: a.family })));
        else callback(null, first.address, first.family);
      })
      .catch((err: NodeJS.ErrnoException) => callback(err, '', 0));
  };
}

/** True when Node's fetch sends requests through the HTTP(S)_PROXY from the environment (NODE_USE_ENV_PROXY=1). */
function fetchUsesEnvProxy(): boolean {
  const env = process.env;
  if (!/^(1|true)$/i.test(env.NODE_USE_ENV_PROXY ?? '')) return false;
  return Boolean(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy);
}

function requestBody(body: RequestInit['body']): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError('safeFetch only sends string, URLSearchParams or byte bodies');
}

/** One HTTP exchange (no redirects) over a socket whose address came from `lookup`. Mirrors fetch()'s Response. */
function pinnedRequest(url: URL, init: RequestInit, lookup: net.LookupFunction): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const signal = init.signal ?? undefined;
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
      return;
    }
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip, deflate, br');
    if (!headers.has('accept')) headers.set('accept', '*/*');
    const body = requestBody(init.body);
    if (body && init.body instanceof URLSearchParams && !headers.has('content-type')) {
      headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    }
    if (body) headers.set('content-length', String(body.byteLength));
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(url, { method, headers: Object.fromEntries(headers), lookup, agent: false, signal });
    req.on('error', (err) => {
      // Same shape as fetch(): network failures are TypeError('fetch failed') with the socket error as the cause.
      reject(err instanceof UnsafeUrlError || err.name === 'AbortError' ? err : new TypeError('fetch failed', { cause: err }));
    });
    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 599) {
        res.destroy();
        reject(new TypeError(`Unexpected HTTP status ${status} from ${url.host}`));
        return;
      }
      const out = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (Array.isArray(value)) for (const v of value) out.append(name, v);
        else if (value !== undefined) out.set(name, value);
      }
      const noBody = method === 'HEAD' || status === 204 || status === 205 || status === 304;
      let stream: Readable = res;
      if (!noBody) {
        const encoding = (res.headers['content-encoding'] ?? '').trim().toLowerCase();
        const decoder =
          encoding === 'gzip' || encoding === 'x-gzip'
            ? zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH })
            : encoding === 'deflate'
              ? zlib.createUnzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH })
              : encoding === 'br'
                ? zlib.createBrotliDecompress({ finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH })
                : null;
        if (decoder) stream = pipeline(res, decoder, () => undefined);
      } else {
        res.resume();
      }
      const response = new Response(noBody ? null : (Readable.toWeb(stream) as ReadableStream<Uint8Array>), {
        status,
        statusText: res.statusMessage ?? '',
        headers: out,
      });
      Object.defineProperty(response, 'url', { value: url.toString() });
      resolve(response);
    });
    req.end(body);
  });
}

/**
 * fetch() that re-validates every redirect hop with assertPublicUrl. Follows at most `maxRedirects` redirects.
 * Without an outbound proxy, each connection goes to an address that guardedLookup resolved and checked itself
 * (no DNS rebinding between check and connect). Behind an environment proxy (NODE_USE_ENV_PROXY), the proxy
 * resolves host names and the guard relies on the check made here.
 */
export async function safeFetch(
  rawUrl: string,
  init: RequestInit & { policy?: UrlPolicy; maxRedirects?: number } = {},
): Promise<Response> {
  const { policy, maxRedirects = 5, ...rest } = init;
  const lookup = guardedLookup(policy);
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = await assertPublicUrl(current, policy);
    const res = fetchUsesEnvProxy() ? await fetch(url, { ...rest, redirect: 'manual' }) : await pinnedRequest(url, rest, lookup);
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) return res;
      current = new URL(location, url).toString();
      await res.body?.cancel().catch(() => undefined);
      continue;
    }
    return res;
  }
  throw new UnsafeUrlError(`Too many redirects for ${rawUrl}`);
}
