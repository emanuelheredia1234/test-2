import type { TrackedLink } from '../../shared/types';
import type { MarketingService, RequestInfo } from '../deps';
import { badRequest } from '../util/errors';
import { errorMessage, hostOf, slugify, truncate } from '../util/misc';
import { assertPublicUrl, normalizeUrl, UnsafeUrlError } from '../util/net';
import { requireCampaign, type MarketingContext } from './context';
import { cleanReferrer, isBot, normaliseChannel, oneLine, visitorHash } from './visitor';

const MAX_URL = 2000;
const MAX_LABEL = 200;
const CODE_RE = /^[A-Za-z0-9]{3,16}$/;
const OWN_PAGE_PATH = /^\/p\/([a-z0-9][a-z0-9-]*)\/?$/;
/** Used for utm_source / ch when a link has no channel. */
const FALLBACK_CHANNEL = 'other';

export interface Attribution {
  channel: string;
  code: string;
  campaignSlug: string;
  /** Host of this app (no "www."), to recognise our own /p/ pages. */
  ownHost: string;
}

/**
 * The redirect target of a tracked link: utm_source/utm_medium/utm_campaign (each only when the target does not set
 * it already) and, for our own landing pages, ch and l so the page can attribute its leads. Parameters are appended
 * to the query as written, so existing (possibly signed) parameters are not re-encoded.
 */
export function trackedDestination(target: string, a: Attribution): string {
  const url = new URL(target);
  const channel = a.channel || FALLBACK_CHANNEL;
  const wanted: [string, string][] = [
    ['utm_source', channel],
    ['utm_medium', 'rainmaker'],
    ['utm_campaign', a.campaignSlug],
  ];
  if (a.ownHost && hostOf(url.href) === a.ownHost && OWN_PAGE_PATH.test(url.pathname)) wanted.push(['ch', channel], ['l', a.code]);
  const additions = wanted
    .filter(([key, value]) => value && !url.searchParams.has(key))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  if (additions.length === 0) return url.toString();
  const existing = url.search.length > 1 ? url.search.slice(1) : '';
  url.search = existing ? `${existing}&${additions.join('&')}` : additions.join('&');
  return url.toString();
}

type LinkService = Pick<MarketingService, 'createLink' | 'resolveLink'>;

export function createLinkService(ctx: MarketingContext): LinkService {
  const { repos, box, log } = ctx;
  const ownHost = () => hostOf(ctx.base());
  const ownHostname = (): string => {
    try {
      return new URL(ctx.base()).hostname;
    } catch {
      return '';
    }
  };

  async function countClick(link: TrackedLink, info: RequestInfo): Promise<void> {
    try {
      await Promise.all([
        repos.links.bumpClicks(link.id),
        repos.visits.add({
          kind: 'click',
          refId: link.id,
          campaignId: link.campaignId,
          channel: link.channel,
          referrer: cleanReferrer(info.referrer ?? ''),
          visitor: visitorHash(box, info.ip ?? '', info.userAgent ?? ''),
        }),
      ]);
    } catch (err) {
      // A statistics failure must never break the redirect.
      log.warn(`could not count a click on /r/${link.code}: ${errorMessage(err)}`);
    }
  }

  return {
    async createLink(input) {
      const campaign = await requireCampaign(ctx, input.campaignId);
      const raw = oneLine(String(input.targetUrl ?? ''));
      if (!raw) throw badRequest('A target URL is required');
      if (raw.length > MAX_URL) throw badRequest('The target URL is too long (at most 2,000 characters)');
      const targetUrl = normalizeUrl(raw);
      if (!targetUrl) throw badRequest(`Tracked links must point to an http(s) web address (got "${truncate(raw, 120)}")`);
      const parsed = new URL(targetUrl);
      if (parsed.username || parsed.password) throw badRequest('A tracked link must not contain a user name or password');
      const own = ownHostname();
      try {
        await assertPublicUrl(targetUrl, { allowHosts: own ? [own] : [] });
      } catch (err) {
        if (err instanceof UnsafeUrlError) throw badRequest(err.message);
        throw err;
      }
      // A link to one of our own landing pages that does not exist would send every click to a 404.
      const ownSlug = hostOf(targetUrl) === ownHost() ? OWN_PAGE_PATH.exec(parsed.pathname)?.[1] : undefined;
      if (ownSlug && !(await repos.pages.getBySlug(ownSlug))) {
        throw badRequest(`There is no landing page at /p/${ownSlug}; save the page before linking to it`);
      }
      return repos.links.create({
        campaignId: campaign.id,
        targetUrl,
        label: truncate(oneLine(input.label ?? ''), MAX_LABEL),
        channel: normaliseChannel(input.channel) || FALLBACK_CHANNEL,
      });
    },

    async resolveLink(code, info) {
      if (typeof code !== 'string' || !CODE_RE.test(code)) return null;
      // Codes are generated in lower case; people retyping a printed link may not keep the case.
      const link = await repos.links.getByCode(code.toLowerCase());
      if (!link) return null;
      if (!isBot(info.userAgent ?? '')) await countClick(link, info);
      const campaign = await repos.campaigns.get(link.campaignId);
      return trackedDestination(link.targetUrl, {
        channel: link.channel,
        code: link.code,
        campaignSlug: campaign ? slugify(campaign.name) : '',
        ownHost: ownHost(),
      });
    },
  };
}
