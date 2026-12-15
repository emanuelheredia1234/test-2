import type { LandingPage, LandingPageDetail } from '../../shared/types';
import type { MarketingService, RequestInfo } from '../deps';
import { badRequest, notFound } from '../util/errors';
import { errorMessage, Mutex, newId, slugify, truncate } from '../util/misc';
import { requireCampaign, type MarketingContext } from './context';
import { helperSnippet } from './helper-script';
import { injectBeforeBodyEnd, isCompleteDocument, wireLeadForms } from './html';
import { verifyPreviewToken } from './preview';
import { channelFromQuery, cleanReferrer, isBot, normaliseLinkCode, oneLine, visitorHash } from './visitor';

export const MAX_PAGE_BYTES = 400 * 1024;
const MAX_TITLE = 200;
/** Same shape the public route accepts. */
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;
const SLUG_SUFFIX_TRIES = 50;

/**
 * The page runs with an opaque origin (CSP sandbox without allow-same-origin), so its scripts can never call the
 * dashboard API with the owner's cookie, while forms, scripts and user-initiated navigation keep working.
 */
export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy':
    'sandbox allow-forms allow-scripts allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Cache-Control': 'no-store',
};

/** Added to an owner preview (/p/<slug>?preview=<token>): never indexed, never cached. */
export const PREVIEW_HEADERS: Readonly<Record<string, string>> = {
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'no-store',
};

export const leadAction = (slug: string): string => `/p/${slug}/lead`;

export function pageSummary(page: LandingPageDetail): LandingPage {
  const { html: _html, ...summary } = page;
  return summary;
}

/** The slug the caller asked for: tolerates "/p/x", full page URLs and stray query strings; else the title. */
function requestedSlug(slug: string | undefined, title: string): string {
  const cleaned = (slug ?? '')
    .trim()
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/^\/*p\//i, '')
    .replace(/[?#].*$/, '');
  return slugify(cleaned || title);
}

type PageService = Pick<MarketingService, 'savePage' | 'renderPage'>;

export function createPageService(ctx: MarketingContext): PageService {
  const { repos, bus, box, log } = ctx;
  // One save at a time, so two saves of the same new slug cannot both try to create it.
  const saving = new Mutex();

  /**
   * Find the slug to write: the first of base, base-2, base-3… that is free or already belongs to this campaign
   * (then that page is updated). Slugs are global because pages are served at /p/<slug>.
   */
  async function claimSlug(base: string, campaignId: string): Promise<{ slug: string; existing: LandingPageDetail | null }> {
    for (let n = 1; n <= SLUG_SUFFIX_TRIES; n++) {
      const slug = n === 1 ? base : `${base}-${n}`;
      const page = await repos.pages.getBySlug(slug);
      if (!page) return { slug, existing: null };
      if (page.campaignId === campaignId) return { slug, existing: page };
    }
    return { slug: `${base}-${newId('x', 6).slice(2)}`, existing: null };
  }

  async function countView(page: LandingPageDetail, info: RequestInfo, channel: string): Promise<void> {
    try {
      await Promise.all([
        repos.pages.bumpViews(page.id),
        repos.visits.add({
          kind: 'view',
          refId: page.id,
          campaignId: page.campaignId,
          channel,
          referrer: cleanReferrer(info.referrer ?? ''),
          visitor: visitorHash(box, info.ip ?? '', info.userAgent ?? ''),
        }),
      ]);
    } catch (err) {
      // Statistics must never cost the visitor the page.
      log.warn(`could not count a view of /p/${page.slug}: ${errorMessage(err)}`);
    }
  }

  return {
    async savePage(input) {
      const campaign = await requireCampaign(ctx, input.campaignId);
      const title = truncate(oneLine(String(input.title ?? '')), MAX_TITLE);
      if (!title) throw badRequest('A page title is required');
      const html = String(input.html ?? '').replace(/\u0000/g, '');
      if (!html.trim()) throw badRequest('The page HTML is empty');
      const bytes = Buffer.byteLength(html, 'utf8');
      if (bytes > MAX_PAGE_BYTES) throw badRequest(`The page is ${Math.ceil(bytes / 1024)} KB of HTML; the limit is 400 KB`);
      if (!isCompleteDocument(html)) throw badRequest('Send a complete HTML document (<!doctype html><html> … </html>)');
      const baseSlug = requestedSlug(input.slug, title);

      const { page, created } = await saving.run(async () => {
        const { slug, existing } = await claimSlug(baseSlug, campaign.id);
        if (existing) {
          const updated = await repos.pages.update(existing.id, { title, html, status: input.publish ? 'published' : undefined });
          if (!updated) throw notFound('The landing page was deleted while saving');
          return { page: updated, created: false };
        }
        const fresh = await repos.pages.create({ campaignId: campaign.id, slug, title, html, status: input.publish ? 'published' : 'draft' });
        return { page: fresh, created: true };
      });

      const summary = pageSummary(page);
      const name = truncate(page.title, 100);
      const eventTitle = created
        ? page.status === 'published'
          ? `Published a new landing page "${name}" at ${page.url}`
          : `Drafted a new landing page "${name}" (${page.url})`
        : `Updated the landing page "${name}" (${page.status}, ${page.url})`;
      await bus.emit({
        type: 'page.saved',
        level: page.status === 'published' ? 'success' : 'info',
        campaignId: campaign.id,
        title: eventTitle,
        data: { page: summary },
      });
      return summary;
    },

    async renderPage(slug, info, opts) {
      if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return null;
      const page = await repos.pages.getBySlug(slug);
      if (!page) return null;
      const query = info.query ?? {};
      if (opts?.preview && verifyPreviewToken(box, opts.preview, page)) {
        // The owner's preview: drafts too, nothing counted, and the forms post to the preview lead route.
        const action = `${leadAction(page.slug)}?preview=${encodeURIComponent(opts.preview)}`;
        const wired = wireLeadForms(page.html, { action, channel: '', link: '' });
        return {
          html: injectBeforeBodyEnd(wired.html, helperSnippet({ action, thanks: query.thanks === '1' })),
          headers: { ...PAGE_HEADERS, ...PREVIEW_HEADERS },
          preview: true,
        };
      }
      if (page.status !== 'published') return null;
      // The thank-you view after a submit is the same visitor coming back, not a new view.
      const thanks = query.thanks === '1';
      const channel = channelFromQuery(query);
      if (!thanks && !isBot(info.userAgent ?? '')) await countView(page, info, channel);
      const action = leadAction(page.slug);
      const wired = wireLeadForms(page.html, { action, channel, link: normaliseLinkCode(query.l) });
      return { html: injectBeforeBodyEnd(wired.html, helperSnippet({ action, thanks })), headers: { ...PAGE_HEADERS } };
    },
  };
}
