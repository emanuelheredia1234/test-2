import type { Config } from '../config';
import type { ResearchService } from '../deps';
import type { Brain } from '../llm/types';
import type { SettingsStore } from '../settings';
import { BudgetExceededError } from '../util/errors';
import { createLogger, type Logger } from '../util/log';
import { clamp, errorMessage, isAbortError } from '../util/misc';
import { deepResearchFallback, SOURCE_CHARS } from './deep';
import { createDefaultFetcher, fetchDocument, type Fetcher } from './fetch';
import { webSearch } from './search';
import { watchYoutube } from './youtube';

const PAGE_TIMEOUT_MS = 20_000;
const PAGE_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 20_000;
const MAX_MAX_CHARS = 200_000;
/** Shown instead of nothing when a page renders its content with JavaScript. */
const SCRIPT_ONLY_NOTE = '[This page shows little or no text without JavaScript. Open it in the browser to read it.]';

export function createResearchService(opts: {
  brain: Brain;
  settings: SettingsStore;
  config: Config;
  /** Network access; default = safeFetch with the owner's blocked domains. Tests inject a fake. */
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
  log?: Logger;
}): ResearchService {
  const { brain, settings } = opts;
  const log = opts.log ?? createLogger('research');
  const fetcher: Fetcher = opts.fetcher ?? createDefaultFetcher(settings);
  const blockedDomains = async () => (await settings.get()).blockedDomains;
  const readDocument = async (url: string, maxChars: number, signal?: AbortSignal) =>
    fetchDocument(fetcher, url, { timeoutMs: PAGE_TIMEOUT_MS, maxBytes: PAGE_MAX_BYTES, maxChars, signal, blockedDomains: await blockedDomains() });

  const service: ResearchService = {
    search(meta, query, searchOpts = {}) {
      return webSearch({ brain, fetcher, log, blockedDomains }, meta, query, searchOpts.signal);
    },

    async fetchPage(url, pageOpts = {}) {
      const requested = Number.isFinite(pageOpts.maxChars) ? (pageOpts.maxChars as number) : DEFAULT_MAX_CHARS;
      const maxChars = Math.round(clamp(requested, 200, MAX_MAX_CHARS));
      const doc = await readDocument(url, maxChars, pageOpts.signal);
      const text = doc.scripted && doc.text.length < 200 ? [doc.text, SCRIPT_ONLY_NOTE].filter(Boolean).join('\n\n') : doc.text;
      return { url: doc.url, title: doc.title, text, truncated: doc.truncated };
    },

    youtube(meta, url, question, ytOpts = {}) {
      return watchYoutube(brain, meta, url, question, ytOpts.signal);
    },

    async deepResearch(meta, rawQuestion, drOpts = {}) {
      const question = rawQuestion.replace(/\s+/g, ' ').trim().slice(0, 2000);
      if (!question) throw new Error('A research question is required');
      const { signal, onProgress } = drOpts;
      if (await brain.can('deepResearch')) {
        try {
          const res = await brain.deepResearch(meta, { question, onProgress, signal });
          return { report: res.report, citations: res.citations };
        } catch (err) {
          if (signal?.aborted || isAbortError(err) || err instanceof BudgetExceededError) throw err;
          log.warn(`provider deep research failed, using search-and-read research instead: ${errorMessage(err)}`);
        }
      }
      return deepResearchFallback(
        {
          brain,
          log,
          search: (query) => service.search(meta, query, { signal }),
          fetchPage: (url) => readDocument(url, SOURCE_CHARS, signal),
        },
        meta,
        question,
        { onProgress, signal },
      );
    },
  };
  return service;
}
