import { Router } from 'express';
import { z } from 'zod';
import type { PagePreview } from '../../../shared/api';
import type { LeadStatus } from '../../../shared/types';
import { createPreviewToken } from '../../marketing/preview';
import { badRequest, notFound } from '../../util/errors';
import { dayKey, truncate } from '../../util/misc';
import type { HttpContext } from '../context';
import { leadsCsv } from '../csv';
import { idParam, idString, oneOf, parseBody, queryEnum, queryInt, queryString } from '../validate';

const LEAD_STATUSES: readonly LeadStatus[] = ['new', 'contacted', 'qualified', 'won', 'lost'];
const MAX_PAGE_BYTES = 400 * 1024;

const leadPatch = z.object({
  status: oneOf(LEAD_STATUSES).optional(),
  notes: z.string().max(5000).optional(),
  value: z.number().min(0).max(1e9).nullable().optional(),
  name: z.string().trim().max(200).optional(),
  email: z.string().trim().max(320).optional(),
  phone: z.string().trim().max(50).optional(),
});

const conversionBody = z.object({
  campaignId: idString,
  leadId: idString.nullable().optional(),
  amount: z.number().min(0).max(1e9).nullable().optional(),
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, 'Use a 3-letter currency code such as USD')
    .optional(),
  note: z.string().max(1000).optional(),
});

const linkBody = z.object({
  campaignId: idString,
  // The marketing service normalises and guards the address (public http(s) or one of our own /p/ pages).
  targetUrl: z.string().trim().min(1, 'Enter where the link should lead').max(2000),
  label: z.string().trim().max(200).optional(),
  channel: z.string().trim().max(60).optional(),
});

const pagePatch = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  html: z
    .string()
    .min(1)
    .refine((html) => Buffer.byteLength(html, 'utf8') <= MAX_PAGE_BYTES, { message: 'The page must be at most 400 KB of HTML' })
    .optional(),
  status: z.enum(['draft', 'published', 'archived']).optional(),
});

/** /api/metrics, /api/leads/*, /api/conversions, /api/pages/*, /api/links/*. */
export function sellingRoutes(ctx: HttpContext): Router {
  const { deps } = ctx;
  const router = Router();

  router.get('/metrics', async (req, res) => {
    res.json(
      await deps.repos.metrics.summary({
        campaignId: queryString(req, 'campaignId', 64),
        days: queryInt(req, 'days', { min: 1, max: 365 }),
      }),
    );
  });

  router.get('/leads', async (req, res) => {
    res.json(
      await deps.repos.leads.list({
        campaignId: queryString(req, 'campaignId', 64),
        status: queryEnum(req, 'status', LEAD_STATUSES),
        limit: queryInt(req, 'limit', { min: 1, max: 5000 }),
      }),
    );
  });

  router.get('/leads/export.csv', async (req, res) => {
    const leads = await deps.repos.leads.list({ campaignId: queryString(req, 'campaignId', 64), limit: 5000 });
    res
      .set('Cache-Control', 'no-store')
      .attachment(`leads-${dayKey()}.csv`)
      .type('text/csv; charset=utf-8')
      .send(leadsCsv(leads));
  });

  router.patch('/leads/:id', async (req, res) => {
    const lead = await deps.repos.leads.update(idParam(req), parseBody(leadPatch, req.body));
    if (!lead) throw notFound('Lead not found');
    res.json(lead);
  });

  router.delete('/leads/:id', async (req, res) => {
    const lead = await deps.repos.leads.get(idParam(req));
    if (!lead) throw notFound('Lead not found');
    await deps.repos.leads.delete(lead.id);
    res.json({ ok: true });
  });

  router.post('/conversions', async (req, res) => {
    const body = parseBody(conversionBody, req.body);
    if (!(await deps.repos.campaigns.get(body.campaignId))) throw notFound('Campaign not found');
    if (body.leadId) {
      const lead = await deps.repos.leads.get(body.leadId);
      if (!lead || lead.campaignId !== body.campaignId) throw badRequest('That lead does not belong to this campaign');
    }
    const conversion = await deps.marketing.recordConversion({
      campaignId: body.campaignId,
      leadId: body.leadId ?? null,
      amount: body.amount ?? null,
      currency: body.currency?.toUpperCase(),
      source: 'manual',
      note: body.note,
    });
    res.json(conversion);
  });

  router.get('/pages', async (req, res) => {
    res.json(await deps.repos.pages.list({ campaignId: queryString(req, 'campaignId', 64) }));
  });

  router.get('/pages/:id', async (req, res) => {
    const page = await deps.repos.pages.get(idParam(req));
    if (!page) throw notFound('Page not found');
    res.json(page);
  });

  router.patch('/pages/:id', async (req, res) => {
    const page = await deps.repos.pages.update(idParam(req), parseBody(pagePatch, req.body));
    if (!page) throw notFound('Page not found');
    const { html: _html, ...summary } = page;
    await deps.bus.emit({
      type: 'page.saved',
      level: 'info',
      campaignId: page.campaignId,
      title: `You updated the landing page "${truncate(page.title, 100)}" (${page.status})`,
      data: { page: summary },
    });
    res.json(page);
  });

  router.post('/pages/:id/preview', async (req, res) => {
    const page = await deps.repos.pages.get(idParam(req));
    if (!page) throw notFound('Page not found');
    const { token, expiresAt } = createPreviewToken(deps.box, page);
    const body: PagePreview = { url: `${page.url}?preview=${token}`, expiresAt: expiresAt.toISOString() };
    res.json(body);
  });

  router.delete('/pages/:id', async (req, res) => {
    const page = await deps.repos.pages.get(idParam(req));
    if (!page) throw notFound('Page not found');
    await deps.repos.pages.delete(page.id);
    res.json({ ok: true });
  });

  router.get('/links', async (req, res) => {
    res.json(await deps.repos.links.list({ campaignId: queryString(req, 'campaignId', 64) }));
  });

  router.post('/links', async (req, res) => {
    const body = parseBody(linkBody, req.body);
    const link = await deps.marketing.createLink({
      campaignId: body.campaignId,
      targetUrl: body.targetUrl,
      label: body.label,
      channel: body.channel,
    });
    res.json(link);
  });

  router.delete('/links/:id', async (req, res) => {
    const link = await deps.repos.links.get(idParam(req));
    if (!link) throw notFound('Link not found');
    await deps.repos.links.delete(link.id);
    res.json({ ok: true });
  });

  return router;
}
