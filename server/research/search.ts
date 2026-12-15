import type { Brain, CallMeta } from '../llm/types';
import type { Logger } from '../util/log';
import { errorMessage, hostMatches, isAbortError } from '../util/misc';
import { cleanLine, decodeText, parseDocument } from './extract';
import { fetchRaw, FetchError, type Fetcher } from './fetch';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchResponse {
  answer: string;
  results: SearchResult[];
}

export const MAX_RESULTS = 8;
const DDG_ENDPOINT = 'https://html.duckduckgo.com/html/';
const SEARCH_TIMEOUT_MS = 15_000;
const SEARCH_MAX_BYTES = 2 * 1024 * 1024;

/** Result links of DuckDuckGo's HTML endpoint point at a redirector (//duckduckgo.com/l/?uddg=<target>). */
export function decodeDuckDuckGoUrl(href: string): string | null {
  const raw = href.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.startsWith('//') ? `https:${raw}` : raw, 'https://duckduckgo.com');
  } catch {
    return null;
  }
  if (hostMatches(url.hostname, 'duckduckgo.com')) {
    const target = url.pathname.startsWith('/l/') ? url.searchParams.get('uddg') : null;
    if (!target) return null; // ads (y.js) and internal links
    try {
      url = new URL(target);
    } catch {
      return null;
    }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.hash = '';
  return url.toString();
}

/** DuckDuckGo answered with its "are you a human" challenge instead of results. */
export function isDuckDuckGoChallenge(html: string): boolean {
  return /anomaly-modal|anomaly\.js|challenge-form/i.test(html);
}

/** Organic results of a DuckDuckGo HTML results page (ads skipped). */
export function parseDuckDuckGo(html: string): SearchResult[] {
  const document = parseDocument(html);
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (const block of Array.from(document.querySelectorAll('.result'))) {
    if (block.classList.contains('result--ad') || block.querySelector('.badge--ad')) continue;
    const link = block.querySelector('a.result__a');
    const url = decodeDuckDuckGoUrl(link?.getAttribute('href') ?? '');
    if (!link || !url || seen.has(url)) continue;
    seen.add(url);
    results.push({
      title: cleanLine(link.textContent ?? '', 200) || url,
      url,
      snippet: cleanLine(block.querySelector('.result__snippet')?.textContent ?? '', 400),
    });
  }
  return results;
}

export interface SearchContext {
  brain: Brain;
  fetcher: Fetcher;
  log: Logger;
  blockedDomains: () => Promise<string[]>;
}

function allowed(url: string, blocked: string[]): boolean {
  try {
    const host = new URL(url).hostname;
    return !blocked.some((domain) => hostMatches(host, domain));
  } catch {
    return false;
  }
}

async function nativeSearch(ctx: SearchContext, meta: Omit<CallMeta, 'role'>, query: string, signal?: AbortSignal): Promise<SearchResponse> {
  const { answer, citations } = await ctx.brain.search(meta, query, { signal });
  const seen = new Set<string>();
  const results: SearchResult[] = [];
  for (const c of citations) {
    if (!/^https?:\/\//i.test(c.url) || seen.has(c.url)) continue;
    seen.add(c.url);
    results.push({ title: cleanLine(c.title, 200) || new URL(c.url).hostname, url: c.url, snippet: '' });
  }
  return { answer: answer.trim(), results };
}

async function duckDuckGoSearch(ctx: SearchContext, query: string, blocked: string[], signal?: AbortSignal): Promise<SearchResponse> {
  const raw = await fetchRaw(ctx.fetcher, `${DDG_ENDPOINT}?q=${encodeURIComponent(query)}`, {
    timeoutMs: SEARCH_TIMEOUT_MS,
    maxBytes: SEARCH_MAX_BYTES,
    signal,
    blockedDomains: blocked,
  });
  const html = decodeText(raw.data);
  if (isDuckDuckGoChallenge(html)) {
    // Never try to get past a bot check: report it so the agent can use the browser or the owner can add a key.
    throw new FetchError(
      'The fallback search engine (DuckDuckGo) asked for a human verification. Add an AI provider key with built-in web search, or search in the browser.',
      raw.status,
    );
  }
  return { answer: '', results: parseDuckDuckGo(html) };
}

/**
 * Web search: the brain's native search when a provider offers it, otherwise (or when it fails) DuckDuckGo's
 * HTML endpoint. "No results" is an empty list, never an error; aborts propagate.
 */
export async function webSearch(ctx: SearchContext, meta: Omit<CallMeta, 'role'>, rawQuery: string, signal?: AbortSignal): Promise<SearchResponse> {
  const query = rawQuery.replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!query) return { answer: '', results: [] };
  const blocked = await ctx.blockedDomains();
  const finish = (res: SearchResponse): SearchResponse => ({
    answer: res.answer,
    results: res.results.filter((r) => allowed(r.url, blocked)).slice(0, MAX_RESULTS),
  });

  if (await ctx.brain.can('search')) {
    try {
      const res = await nativeSearch(ctx, meta, query, signal);
      if (res.answer || res.results.length > 0) return finish(res);
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      ctx.log.warn(`native web search failed, using the fallback search engine: ${errorMessage(err)}`);
    }
  }
  return finish(await duckDuckGoSearch(ctx, query, blocked, signal));
}
