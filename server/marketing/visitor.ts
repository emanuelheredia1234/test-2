import type { CryptoBox } from '../crypto/box';

/**
 * Crawlers, link-preview fetchers, uptime monitors, HTTP libraries and headless browsers (including the agent's own
 * browser). They still get the page or the redirect; they are just not counted as visitors.
 */
const BOT_UA = new RegExp(
  [
    '(?<!cu)bot', // "cubot" is a phone brand
    'crawl', 'spider', 'slurp', 'preview', 'scanner', 'monitor', 'uptime', 'pingdom', 'lighthouse', 'headless',
    'phantomjs', 'facebookexternalhit', 'facebookcatalog', 'meta-externalagent', 'embedly', 'whatsapp', 'vkshare',
    'feedfetcher', 'mediapartners', 'chatgpt', 'claude', 'anthropic', 'perplexity', 'bytespider', 'curl/', 'wget',
    'httpie', 'python', 'java/', 'okhttp', 'go-http-client', 'node-fetch', 'undici', 'axios', 'libwww', 'httpclient',
    'scrapy',
  ].join('|'),
  'i',
);

/** Real browsers always send a long user agent; anything empty or tiny is a script. */
export function isBot(userAgent: string): boolean {
  const ua = userAgent.trim();
  return ua.length < 12 || BOT_UA.test(ua);
}

/** Anonymous, stable-per-device visitor id. The raw IP is never stored. */
export function visitorHash(box: CryptoBox, ip: string, userAgent: string): string {
  return box.hmac(ip + userAgent, 'visitor');
}

/** Hash of the client address alone, for the per-address backstop limit. */
export function addressHash(box: CryptoBox, ip: string): string {
  return box.hmac(ip, 'visitor-ip');
}

/** "Facebook Group" → "facebook-group". Channels are labels in metrics and UTM values, so keep them tidy. */
export function normaliseChannel(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 40)
    .replace(/[-.]+$/g, '');
}

/** Tracked-link codes are short alphanumerics; anything else in an `l` parameter is ignored. */
export function normaliseLinkCode(raw: unknown): string {
  return typeof raw === 'string' && /^[A-Za-z0-9]{3,16}$/.test(raw.trim()) ? raw.trim() : '';
}

/** The channel a visitor arrived through, from `ch` or else `utm_source`. */
export function channelFromQuery(query: Record<string, string>): string {
  return normaliseChannel(query.ch) || normaliseChannel(query.utm_source);
}

/** Origin + path of an http(s) referrer; query strings and fragments can carry personal data, so they are dropped. */
export function cleanReferrer(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return `${url.origin}${url.pathname}`.slice(0, 300);
  } catch {
    return '';
  }
}

/**
 * Remove characters PostgreSQL cannot store (NUL) and other invisible control characters, keeping tabs and
 * line breaks.
 */
export function stripControl(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

/** Single-line text: control characters removed, whitespace collapsed, trimmed. */
export function oneLine(text: string): string {
  return stripControl(text).replace(/\s+/g, ' ').trim();
}
