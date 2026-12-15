import express, { Router } from 'express';
import { z } from 'zod';
import type { Repos } from '../../db/repos';
import { forbidden, notFound } from '../../util/errors';
import { dayKey, Mutex } from '../../util/misc';
import type { HttpContext } from '../context';
import { RateLimiter } from '../ratelimit';
import { ipLimit } from '../security';
import { parseBody, queryString } from '../validate';

/** 1×1 transparent GIF89a. */
const GIF = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BOT_RE = /bot|crawl|spider|slurp|preview|facebookexternalhit|monitor|headless|curl|wget|python-requests|httpclient/i;
/**
 * Pixel conversions counted per campaign per UTC day. The pixel is unauthenticated (anyone who knows the campaign id
 * can load it), so this caps how many forged sales, events and owner notifications a stranger can cause, and it
 * bounds the de-duplication record kept in memory and in kv. Owners with more sales use the signed webhook.
 */
export const MAX_PIXEL_CONVERSIONS_PER_DAY = 200;

/** Form posts send strings; '' means "not given". */
const blankToUndefined = (v: unknown) => (v === '' ? undefined : v);

const hookBody = z.object({
  amount: z.preprocess(blankToUndefined, z.coerce.number().min(0).max(1e9).nullable().optional()),
  currency: z.preprocess(blankToUndefined, z.string().trim().regex(/^[A-Za-z]{3}$/, 'Use a 3-letter currency code').optional()),
  email: z.preprocess(blankToUndefined, z.string().trim().max(320).optional()),
  note: z.preprocess(blankToUndefined, z.string().max(1000).optional()),
});

/**
 * "At most one pixel conversion per visitor per campaign per day", kept in kv `pixel-seen` so a restart does
 * not double-count. The record holds only today's keys and resets when the UTC day changes. A campaign that
 * reached MAX_PIXEL_CONVERSIONS_PER_DAY claims nothing more that day, so the record stays small.
 */
function createPixelDedupe(repos: Repos, onCapped: (campaignId: string) => void): { claim(campaignId: string, visitor: string): Promise<boolean> } {
  const mutex = new Mutex();
  let seen: { day: string; keys: Set<string>; perCampaign: Map<string, number> } | null = null;
  const fresh = (day: string, keys: string[]) => {
    const perCampaign = new Map<string, number>();
    for (const k of keys) {
      const c = k.slice(0, k.indexOf(':'));
      perCampaign.set(c, (perCampaign.get(c) ?? 0) + 1);
    }
    return { day, keys: new Set(keys), perCampaign };
  };
  return {
    claim(campaignId, visitor) {
      return mutex.run(async () => {
        const today = dayKey();
        if (!seen) {
          const stored = await repos.kv.get<{ day?: unknown; keys?: unknown }>('pixel-seen');
          const keys = stored?.day === today && Array.isArray(stored.keys) ? stored.keys.filter((k): k is string => typeof k === 'string' && k.includes(':')) : [];
          seen = fresh(today, keys);
        }
        if (seen.day !== today) seen = fresh(today, []);
        const key = `${campaignId}:${visitor}`;
        if (seen.keys.has(key)) return false;
        const count = seen.perCampaign.get(campaignId) ?? 0;
        if (count >= MAX_PIXEL_CONVERSIONS_PER_DAY) {
          if (count === MAX_PIXEL_CONVERSIONS_PER_DAY) {
            seen.perCampaign.set(campaignId, count + 1); // report the cap once per campaign and day
            onCapped(campaignId);
          }
          return false;
        }
        seen.keys.add(key);
        seen.perCampaign.set(campaignId, count + 1);
        await repos.kv.set('pixel-seen', { day: today, keys: [...seen.keys] });
        return true;
      });
    },
  };
}

/** Sale notifications from outside: the conversion webhook and the thank-you-page pixel. */
export function trackingRoutes(ctx: HttpContext): Router {
  const { deps } = ctx;
  const router = Router();
  const pixelLimit = new RateLimiter(60_000, 120);
  const dedupe = createPixelDedupe(deps.repos, (campaignId) =>
    ctx.log.warn(`conversion pixel: campaign ${campaignId} reached ${MAX_PIXEL_CONVERSIONS_PER_DAY} pixel conversions today; further hits are ignored until tomorrow`),
  );

  router.post(
    '/hook/conversion/:campaignId',
    ipLimit('hook', 60),
    express.json({ limit: '64kb' }),
    express.urlencoded({ extended: false, limit: '64kb', parameterLimit: 40 }),
    async (req, res) => {
      const campaignId = req.params.campaignId;
      const campaign = ID_RE.test(campaignId) ? await deps.repos.campaigns.get(campaignId) : null;
      if (!campaign) throw notFound('Unknown campaign');
      const key = queryString(req, 'key', 200) ?? '';
      if (!deps.box.safeEqual(deps.box.hmac(key, 'webhook-key'), deps.box.hmac(campaign.webhookKey, 'webhook-key'))) {
        throw forbidden('Wrong webhook key');
      }
      const body = parseBody(hookBody, req.body);
      let leadId: string | null = null;
      const email = body.email?.toLowerCase();
      if (email) {
        const leads = await deps.repos.leads.list({ campaignId: campaign.id, limit: 5000 });
        leadId = leads.find((l) => l.email.trim().toLowerCase() === email)?.id ?? null;
      }
      await deps.marketing.recordConversion({
        campaignId: campaign.id,
        leadId,
        amount: body.amount ?? null,
        currency: body.currency?.toUpperCase(),
        source: 'webhook',
        note: body.note ?? (email && !leadId ? `Buyer ${email} (no matching lead)` : ''),
      });
      res.json({ ok: true });
    },
  );

  router.get('/t/c.gif', async (req, res) => {
    const campaignId = queryString(req, 'c', 64);
    const ip = req.ip ?? '';
    const userAgent = req.get('user-agent') ?? '';
    try {
      if (campaignId && ID_RE.test(campaignId) && userAgent && !BOT_RE.test(userAgent) && pixelLimit.hit(ip)) {
        const campaign = await deps.repos.campaigns.get(campaignId);
        if (campaign && (await dedupe.claim(campaign.id, deps.box.hmac(ip + userAgent, 'visitor')))) {
          const value = Number(queryString(req, 'v', 30));
          const currency = queryString(req, 'cur', 3);
          await deps.marketing.recordConversion({
            campaignId: campaign.id,
            amount: Number.isFinite(value) && value >= 0 && value <= 1e9 ? value : null,
            currency: currency && /^[A-Za-z]{3}$/.test(currency) ? currency.toUpperCase() : undefined,
            source: 'pixel',
            note: 'Thank-you page pixel',
          });
        }
      }
    } catch (err) {
      // The pixel must never break the buyer's thank-you page.
      ctx.log.warn('conversion pixel failed', err);
    }
    res
      .status(200)
      .set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, max-age=0', 'Cross-Origin-Resource-Policy': 'cross-origin' })
      .send(GIF);
  });

  return router;
}
