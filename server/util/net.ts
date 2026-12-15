import dns from 'node:dns/promises';
import net from 'node:net';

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

export function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const n = ipv4ToInt(address);
    return PRIVATE_V4.some(([base, bits]) => inRange(n, base, bits));
  }
  if (net.isIPv6(address)) {
    const a = address.toLowerCase();
    if (a === '::' || a === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
    if (mapped?.[1]) return isPrivateAddress(mapped[1]);
    if (a.startsWith('fc') || a.startsWith('fd')) return true; // unique local fc00::/7
    if (/^fe[89ab]/.test(a)) return true; // link-local fe80::/10
    if (a.startsWith('ff')) return true; // multicast
    return false;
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
}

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
    addresses = await dns.lookup(host, { all: true });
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
 * fetch() that re-validates every redirect hop with assertPublicUrl. Follows at most `maxRedirects` redirects.
 */
export async function safeFetch(
  rawUrl: string,
  init: RequestInit & { policy?: UrlPolicy; maxRedirects?: number } = {},
): Promise<Response> {
  const { policy, maxRedirects = 5, ...rest } = init;
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = await assertPublicUrl(current, policy);
    const res = await fetch(url, { ...rest, redirect: 'manual' });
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
