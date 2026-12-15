import type { FileMeta, LandingPage, Lead, ProductBrief, TrackedLink, Campaign, Conversion } from '../shared/types';
import type { Supervisor } from './agent/types';
import type { BrowserController } from './browser/types';
import type { Config } from './config';
import type { CryptoBox } from './crypto/box';
import type { Db } from './db';
import type { Repos } from './db/repos';
import type { EventBus } from './events';
import type { Brain, CallMeta, Citation } from './llm/types';
import type { SettingsStore } from './settings';
import type { Logger } from './util/log';

/** Web research that does not need the browser tab. */
export interface ResearchService {
  /**
   * Search the web. Uses the brain's native search when a provider offers it, otherwise a plain HTML search
   * engine fallback. `answer` is a short synthesis (may be '' for the fallback); `results` are the sources.
   */
  search(
    meta: Omit<CallMeta, 'role'>,
    query: string,
    opts?: { signal?: AbortSignal },
  ): Promise<{ answer: string; results: { title: string; url: string; snippet: string }[] }>;
  /** Fetch a public URL over HTTP and return its readable text (HTML → article text; PDFs → extracted text). */
  fetchPage(url: string, opts?: { maxChars?: number; signal?: AbortSignal }): Promise<{ url: string; title: string; text: string; truncated: boolean }>;
  /** Answer a question about a YouTube video. Throws when no configured provider can watch video. */
  youtube(meta: Omit<CallMeta, 'role'>, url: string, question: string, opts?: { signal?: AbortSignal }): Promise<string>;
  /**
   * Multi-source research with a cited report. Uses a provider's deep-research agent when available,
   * otherwise an iterative search → read → synthesise fallback built on search()/fetchPage().
   */
  deepResearch(
    meta: Omit<CallMeta, 'role'>,
    question: string,
    opts?: { onProgress?: (text: string) => void; signal?: AbortSignal },
  ): Promise<{ report: string; citations: Citation[] }>;
}

export interface RequestInfo {
  ip: string;
  userAgent: string;
  referrer: string;
  /** Query parameters of the request (utm_*, ch, ...). */
  query: Record<string, string>;
}

/** Everything that faces buyers: hosted landing pages, tracked links, leads, conversions, generated images. */
export interface MarketingService {
  /** Create or update (by slug within the campaign) a landing page from a complete HTML document. */
  savePage(input: { campaignId: string; slug?: string; title: string; html: string; publish?: boolean }): Promise<LandingPage>;
  /**
   * Render a published page for a visitor: counts the view and injects the lead-form + tracking helper.
   * Returns null when the page does not exist or is not published.
   * With a valid `preview` token (server/marketing/preview.ts) for this page it renders the owner's preview instead:
   * drafts too, no view counted, noindex headers, lead forms posting to the preview lead route. Invalid tokens are ignored.
   */
  renderPage(
    slug: string,
    info: RequestInfo,
    opts?: { preview?: string },
  ): Promise<{ html: string; headers: Record<string, string>; preview?: boolean } | null>;
  /**
   * Store a lead submitted from a landing page (honeypot + rate limit applied). Emits 'lead.created'.
   * With a valid `preview` token the submission is only validated: nothing is stored, counted, emitted or sent, and
   * a placeholder lead with id '' is returned.
   */
  submitLead(slug: string, fields: Record<string, unknown>, info: RequestInfo, opts?: { preview?: string }): Promise<Lead | null>;
  createLink(input: { campaignId: string; targetUrl: string; label?: string; channel?: string }): Promise<TrackedLink>;
  /** Count a click and return the destination URL (with UTM parameters), or null for an unknown code. */
  resolveLink(code: string, info: RequestInfo): Promise<string | null>;
  recordConversion(input: { campaignId: string; leadId?: string | null; amount?: number | null; currency?: string; source?: string; note?: string }): Promise<Conversion>;
  /** Generate an image with the brain, store it as a public asset and return it with its public URL. */
  generateImage(
    meta: Omit<CallMeta, 'role'>,
    input: { campaignId: string; prompt: string; name?: string; aspectRatio?: '1:1' | '16:9' | '9:16' | '4:3' | '3:4' | '4:5'; signal?: AbortSignal },
  ): Promise<FileMeta & { url: string }>;
  /** Absolute public URL of a public file. */
  fileUrl(file: Pick<FileMeta, 'id' | 'name'>): string;
}

/** Turning "a website or a file" into knowledge about the product. */
export interface IngestService {
  /** Store an uploaded file and extract its text when it is a document (pdf, docx, txt, md, html, csv, json). */
  ingestFile(campaignId: string, file: { name: string; mime: string; data: Buffer }): Promise<FileMeta>;
  /** Fetch the most informative pages of a site (home, pricing, about, product/feature, FAQ...), same host only. */
  crawlSite(url: string, opts?: { maxPages?: number; signal?: AbortSignal }): Promise<{ url: string; title: string; text: string }[]>;
  /** Read the campaign's website and files and distil them into a product brief with the model. */
  buildBrief(meta: Omit<CallMeta, 'role'>, campaign: Campaign, opts?: { signal?: AbortSignal }): Promise<ProductBrief>;
}

/** The dependency container handed to every module. Built once in server/index.ts (and by tests). */
export interface Deps {
  config: Config;
  db: Db;
  repos: Repos;
  box: CryptoBox;
  bus: EventBus;
  settings: SettingsStore;
  brain: Brain;
  browser: BrowserController;
  research: ResearchService;
  marketing: MarketingService;
  ingest: IngestService;
  supervisor: Supervisor;
  /** Externally reachable origin without trailing slash, e.g. https://my-app.replit.app */
  publicBaseUrl(): string;
  log: Logger;
}
