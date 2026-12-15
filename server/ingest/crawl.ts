import type { PageLink } from '../research/extract';
import { fetchDocument, type Fetcher } from '../research/fetch';
import type { Logger } from '../util/log';
import { clamp, errorMessage, isAbortError, sleep } from '../util/misc';
import { normalizeUrl } from '../util/net';

export interface CrawledPage {
  url: string;
  title: string;
  text: string;
}

const PAGE_TIMEOUT_MS = 15_000;
const PAGE_MAX_BYTES = 5 * 1024 * 1024;
const PAGE_MAX_CHARS = 12_000;
/** Pause between two requests to the same site. */
const POLITE_DELAY_MS = 250;

/** Pages that describe what is sold, ranked by how much they tell a salesperson. */
const KEYWORDS: [RegExp, number][] = [
  [/\b(pricing|prices?|plans?|tarifs?|preise|precios)\b/, 10],
  [/\b(products?|features?|services?|solutions?|offerings?|what-we-do|programs?|packages?)\b/, 8],
  [/\b(how-it-works|how it works|how-to-use|process)\b/, 7],
  [/\b(about|about-us|company|who-we-are|our-story|mission|team)\b/, 6],
  [/\b(faqs?|questions|help)\b/, 6],
  [/\b(testimonials?|reviews?|case-stud(y|ies)|case stud(y|ies)|customers?|success-stories|clients|results|portfolio)\b/, 5],
  [/\b(shop|store|catalog(ue)?|collections?|menu)\b/, 5],
  [/\b(contact|contact-us|get-in-touch)\b/, 4],
];
/** Never worth fetching: accounts, carts, legal boilerplate, archives and feeds. */
const EXCLUDED_SEGMENTS = new Set([
  'login', 'log-in', 'signin', 'sign-in', 'signup', 'sign-up', 'register', 'account', 'my-account', 'cart', 'basket',
  'checkout', 'wp-admin', 'wp-login.php', 'admin', 'logout', 'search', 'tag', 'tags', 'category', 'categories', 'author',
  'feed', 'rss', 'privacy', 'privacy-policy', 'terms', 'terms-of-service', 'terms-and-conditions', 'tos', 'legal',
  'cookies', 'cookie-policy', 'imprint', 'impressum', 'disclaimer', 'gdpr', 'sitemap', 'cdn-cgi', 'wp-content', 'wp-json',
]);
/** Sections of individual posts; only their index pages are of (little) interest. */
const ARCHIVE_SECTIONS = new Set(['blog', 'news', 'press', 'articles', 'posts', 'events', 'careers', 'jobs', 'podcast', 'webinars']);
const SKIPPED_EXTENSIONS = /\.(jpe?g|png|gif|webp|avif|svg|ico|css|js|mjs|json|xml|rss|atom|zip|gz|rar|7z|mp4|mov|avi|webm|mp3|wav|ogg|woff2?|ttf|eot|exe|dmg|apk|csv|xlsx?|pptx?|txt)$/i;
const LANGUAGE_SEGMENT = /^[a-z]{2}([-_][a-z]{2})?$/i;

function siteOf(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
}

/** Identity of a page for de-duplication: host without www, path without trailing slash, no tracking parameters. */
function pageKey(url: string): string {
  const u = new URL(url);
  for (const param of [...u.searchParams.keys()]) if (/^(utm_|fbclid|gclid|ref$)/i.test(param)) u.searchParams.delete(param);
  const path = u.pathname.replace(/\/(index\.(html?|php))?$/i, '').replace(/\/+$/, '') || '/';
  return `${siteOf(url)}${path.toLowerCase()}${u.search}`;
}

/** Ranking score of a same-site link; null = never fetch it. */
export function linkScore(link: PageLink, homePath: string): number | null {
  const url = new URL(link.url);
  let path = url.pathname.toLowerCase();
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep the encoded form of a malformed path
  }
  if (SKIPPED_EXTENSIONS.test(path)) return null;
  const segments = path.split('/').filter(Boolean);
  if (segments.length === 0) return null; // the home page itself
  if (segments.some((s) => EXCLUDED_SEGMENTS.has(s))) return null;
  if ([...url.searchParams.keys()].length > 2) return null;

  const anchor = link.text.toLowerCase();
  let keyword = 0;
  for (const [pattern, score] of KEYWORDS) {
    if (pattern.test(segments.join(' ')) || pattern.test(anchor)) keyword = Math.max(keyword, score);
  }
  let score = keyword + (segments.length === 1 ? 1 : segments.length === 2 ? 0.5 : -1);
  if (ARCHIVE_SECTIONS.has(segments[0]!)) {
    if (segments.length > 1) return null;
    score = Math.min(score, 0.5);
  }
  if (url.search) score -= 2;
  const homeLanguage = homePath.split('/').filter(Boolean)[0] ?? '';
  if (LANGUAGE_SEGMENT.test(segments[0]!) && segments[0] !== homeLanguage.toLowerCase()) score -= 4;
  return score;
}

interface Candidate {
  url: string;
  score: number;
  order: number;
}

export interface CrawlContext {
  fetcher: Fetcher;
  log: Logger;
  blockedDomains: () => Promise<string[]>;
}

/**
 * Read a site the way a salesperson would: the home page, then the most informative same-site pages
 * (pricing, product, about, FAQ…). Sequential and polite. A bad page is skipped; [] when the home page fails.
 */
export async function crawlSite(ctx: CrawlContext, rawUrl: string, opts: { maxPages?: number; signal?: AbortSignal } = {}): Promise<CrawledPage[]> {
  const { signal } = opts;
  const requested = Number.isFinite(opts.maxPages) ? (opts.maxPages as number) : 8;
  const maxPages = Math.round(clamp(requested, 1, 20));
  const start = normalizeUrl(rawUrl);
  if (!start) return [];
  const blockedDomains = await ctx.blockedDomains();
  const fetchOpts = { timeoutMs: PAGE_TIMEOUT_MS, maxBytes: PAGE_MAX_BYTES, maxChars: PAGE_MAX_CHARS, signal, blockedDomains };

  const fetchPage = async (url: string) => {
    try {
      return await fetchDocument(ctx.fetcher, url, fetchOpts);
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      ctx.log.debug(`crawl: skipped ${url}: ${errorMessage(err)}`);
      return null;
    }
  };

  const home = await fetchPage(start);
  if (!home) return [];
  const site = siteOf(home.url);
  const homePath = new URL(home.url).pathname;
  const pages: CrawledPage[] = [{ url: home.url, title: home.title, text: home.text }];
  const visited = new Set([pageKey(start), pageKey(home.url)]);
  const texts = new Set([home.text]);
  const candidates = new Map<string, Candidate>();

  const addLinks = (links: PageLink[]) => {
    for (const link of links) {
      if (siteOf(link.url) !== site) continue;
      const key = pageKey(link.url);
      if (visited.has(key)) continue;
      const score = linkScore(link, homePath);
      if (score === null) continue;
      const existing = candidates.get(key);
      if (existing) existing.score = Math.max(existing.score, score);
      else candidates.set(key, { url: link.url, score, order: candidates.size });
    }
  };
  addLinks(home.links);

  // Bad pages consume attempts too, so a broken site cannot keep the crawl busy for long.
  let attempts = 0;
  while (pages.length < maxPages && attempts < maxPages * 2) {
    const next = [...candidates.entries()]
      .filter(([, c]) => c.score > 0)
      .sort(([, a], [, b]) => b.score - a.score || a.order - b.order)[0];
    if (!next) break;
    const [key, candidate] = next;
    candidates.delete(key);
    visited.add(key);
    attempts++;
    await sleep(POLITE_DELAY_MS, signal);
    const doc = await fetchPage(candidate.url);
    if (!doc || siteOf(doc.url) !== site) continue;
    const finalKey = pageKey(doc.url);
    if (finalKey !== key && visited.has(finalKey)) continue;
    visited.add(finalKey);
    addLinks(doc.links);
    if (!doc.text.trim() || texts.has(doc.text)) continue;
    texts.add(doc.text);
    pages.push({ url: doc.url, title: doc.title, text: doc.text });
  }
  return pages;
}
