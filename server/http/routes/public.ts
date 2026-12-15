import express, { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { notFound } from '../../util/errors';
import { requestInfo, type HttpContext } from '../context';
import { mapError } from '../errors';
import { PLAIN_PAGE_CSP, plainPage } from '../html';
import { ipLimit } from '../security';
import { queryString } from '../validate';
import { PREVIEW_HEADERS } from '../../marketing/pages';
import { verifyPreviewToken } from '../../marketing/preview';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;
const CODE_RE = /^[A-Za-z0-9]{3,16}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Headers every hosted landing page gets unless the marketing service supplies its own. */
const PAGE_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    'sandbox allow-forms allow-scripts allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Cache-Control': 'no-store',
};

const LEAD_CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept',
  'Access-Control-Max-Age': '86400',
};

const leadMultipart = multer({ limits: { fields: 60, fieldSize: 10_000, parts: 60, files: 0 } }).none();

/** Plain, own-property copy of a submitted form: safe keys only, scalar values only. */
function leadFields(body: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return out;
  let count = 0;
  for (const [key, value] of Object.entries(body)) {
    if (count >= 60) break;
    if (FORBIDDEN_KEYS.has(key) || !/^[\w.\-[\] ]{1,64}$/.test(key)) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (Array.isArray(value)) out[key] = value.filter((v) => typeof v === 'string' || typeof v === 'number').join(', ');
    else continue;
    count++;
  }
  return out;
}

function htmlPage(res: Response, status: number, title: string, message: string, link?: { href: string; label: string }): void {
  res
    .status(status)
    .set({ 'Content-Security-Policy': PLAIN_PAGE_CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
    .type('html')
    .send(plainPage(title, [message], { link }));
}

/** RFC 6266 header with an ASCII fallback and the UTF-8 name. */
function disposition(type: 'inline' | 'attachment', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function wantsJson(req: Request): boolean {
  return Boolean(req.is('application/json')) || req.accepts(['html', 'json']) === 'json';
}

/** The owner-preview token of a /p request (only checked for shape here; the marketing service verifies it). */
function previewParam(req: Request): string | undefined {
  const token = queryString(req, 'preview', 100);
  return token && /^[0-9a-z]{1,10}\.[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
}

/** /healthz, landing pages (/p), lead forms, tracked links (/r) and public assets (/f). No session needed. */
export function publicRoutes(ctx: HttpContext): Router {
  const { deps } = ctx;
  const router = Router();

  const isPreview = async (slug: string, token: string): Promise<boolean> => {
    const page = await deps.repos.pages.getBySlug(slug);
    return Boolean(page && verifyPreviewToken(deps.box, token, page));
  };

  router.get('/healthz', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ ok: true });
  });

  // HEAD must not count a view.
  router.head('/p/:slug', ipLimit('page', 120), async (req, res) => {
    const page = SLUG_RE.test(req.params.slug) ? await deps.repos.pages.getBySlug(req.params.slug) : null;
    res.status(page?.status === 'published' ? 200 : 404).set(PAGE_HEADERS).type('html').end();
  });

  router.get('/p/:slug', ipLimit('page', 120), async (req, res) => {
    const slug = req.params.slug;
    const preview = previewParam(req);
    const page = SLUG_RE.test(slug) ? await deps.marketing.renderPage(slug, requestInfo(req), preview ? { preview } : undefined) : null;
    if (!page) {
      htmlPage(res, 404, 'Page not found', 'This page does not exist or is no longer published.');
      return;
    }
    res.status(200).set({ ...PAGE_HEADERS, ...page.headers });
    if (!res.get('Content-Type')) res.type('html');
    res.send(page.html);
  });

  router.options('/p/:slug/lead', (_req, res) => {
    res.status(204).set(LEAD_CORS).end();
  });

  router.post(
    '/p/:slug/lead',
    (_req, res, next) => {
      res.set(LEAD_CORS);
      next();
    },
    ipLimit('lead', 20),
    express.urlencoded({ extended: false, limit: '64kb', parameterLimit: 60 }),
    express.json({ limit: '64kb' }),
    leadMultipart,
    async (req, res) => {
      const slug = req.params.slug;
      const json = wantsJson(req);
      const token = previewParam(req);
      // A valid owner-preview token: the form is checked as usual but no lead is created (see submitLead).
      const preview = token && SLUG_RE.test(slug) ? await isPreview(slug, token) : false;
      const back = `/p/${encodeURIComponent(slug)}${preview ? `?preview=${encodeURIComponent(token!)}` : ''}`;
      if (preview) res.set(PREVIEW_HEADERS);
      try {
        const lead = SLUG_RE.test(slug)
          ? await deps.marketing.submitLead(slug, leadFields(req.body), requestInfo(req), preview ? { preview: token } : undefined)
          : null;
        if (!lead) throw notFound('This page does not exist or is no longer published.');
        if (json) res.set('Cache-Control', 'no-store').json(preview ? { ok: true, preview: true } : { ok: true });
        else res.redirect(303, `${back}${preview ? '&' : '?'}thanks=1`);
      } catch (err) {
        const mapped = mapError(err);
        if (mapped.unexpected) ctx.log.error(`lead submission for /p/${slug} failed`, err);
        if (json) res.status(mapped.status).json(mapped.body);
        else htmlPage(res, mapped.status, 'Your message was not sent', mapped.body.error, { href: back, label: 'Go back and try again' });
      }
    },
  );

  router.get('/r/:code', ipLimit('link', 300), async (req, res) => {
    const code = req.params.code;
    const target = CODE_RE.test(code) ? await deps.marketing.resolveLink(code, requestInfo(req)) : null;
    if (!target) {
      htmlPage(res, 404, 'Link not found', 'This link does not exist or has been removed.');
      return;
    }
    res.set('Cache-Control', 'no-store').redirect(302, target);
  });

  router.get('/f/:id/:name', ipLimit('file', 300), async (req, res) => {
    const id = req.params.id;
    const file = ID_RE.test(id) ? await deps.repos.files.get(id) : null;
    const data = file?.isPublic ? await deps.repos.files.getData(file.id) : null;
    if (!file || !data) {
      htmlPage(res, 404, 'File not found', 'This file does not exist or is not public.');
      return;
    }
    const mime = file.mime || 'application/octet-stream';
    const inline = /^(image|video|audio)\//i.test(mime) || mime.toLowerCase() === 'application/pdf';
    res.set({
      'Content-Type': mime,
      'Content-Disposition': disposition(inline ? 'inline' : 'attachment', file.name),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': 'sandbox',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Cache-Control': 'public, max-age=86400',
      'Accept-Ranges': 'bytes',
    });
    const range = req.range(data.length);
    if (range === -1) {
      res.status(416).set('Content-Range', `bytes */${data.length}`).end();
      return;
    }
    if (Array.isArray(range) && range.type === 'bytes' && range.length === 1 && range[0]) {
      const { start, end } = range[0];
      res.status(206).set('Content-Range', `bytes ${start}-${end}/${data.length}`).send(data.subarray(start, end + 1));
      return;
    }
    res.send(data);
  });

  return router;
}
