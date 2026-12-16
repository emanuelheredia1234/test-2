// Mock API routes: metrics, leads, conversions, pages, links, accounts, browser and the public endpoints.
import { pageHtml } from './fixtures.mjs';
import { HttpError, invalid, notFound, raw } from './http.mjs';
import { browserStatus, emit, emitStatus, metrics, newId } from './state.mjs';

const now = () => new Date().toISOString();
const ok = { ok: true };
const find = (list, id, what) => list.find((x) => x.id === id) ?? (() => { throw notFound(`${what} not found`); })();
const byCampaign = (list, query) => {
  const cid = query.get('campaignId');
  return cid ? list.filter((x) => x.campaignId === cid) : list;
};
const csvCell = (v) => {
  const t = String(v ?? '');
  return /[",\n]/.test(t) || /^[=+\-@]/.test(t) ? `"${t.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : t;
};
// The sandbox flags of the real server (server/marketing/pages.ts PAGE_HEADERS); the fixture pages carry no scripts.
const PAGE_CSP =
  "sandbox allow-forms allow-scripts allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation; default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; form-action 'self'";
const PREVIEW_TTL_MS = 10 * 60_000;
const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)/i;
const channelSlug = (v) =>
  String(v ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40).replace(/[-.]+$/g, '');

/** Owner preview tokens (POST /api/pages/:id/preview): valid for ten minutes, for one page only. */
function previewOk(s, page, token) {
  const entry = token ? s.previews?.get(token) : null;
  return Boolean(entry && entry.pageId === page.id && entry.expires > Date.now());
}

/** The page HTML with its lead form posting to the preview lead route (as the real wireLeadForms does). */
function previewHtml(page, token) {
  const html = page.html ?? pageHtml(page);
  return html.split(`action="/p/${page.slug}/lead"`).join(`action="/p/${page.slug}/lead?preview=${encodeURIComponent(token)}"`);
}
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function bumpToday(s, campaignId, field, by = 1) {
  const series = s.series.get(campaignId);
  const today = series?.find((p) => p.day === now().slice(0, 10));
  if (today) today[field] += by;
}

export function registerSelling(router) {
  const r = (m, p, h) => router.add(m, p, h);

  r('GET', '/api/metrics', ({ s, query }) => metrics(s, query.get('campaignId'), Number(query.get('days')) || 7));

  r('GET', '/api/leads', ({ s, query }) => {
    const status = query.get('status');
    return byCampaign(s.leads, query).filter((l) => !status || l.status === status).slice(0, Number(query.get('limit')) || 500);
  });
  r('PATCH', '/api/leads/:id', ({ s, params, body }) => {
    const l = find(s.leads, params.id, 'Lead');
    for (const k of ['status', 'notes', 'value', 'name', 'email', 'phone']) if (k in body) l[k] = body[k];
    l.updatedAt = now();
    return l;
  });
  r('DELETE', '/api/leads/:id', ({ s, params }) => {
    find(s.leads, params.id, 'Lead');
    s.leads = s.leads.filter((l) => l.id !== params.id);
    return ok;
  });
  r('GET', '/api/leads/export.csv', ({ s, query }) => {
    const cols = ['name', 'email', 'phone', 'status', 'value', 'source', 'message', 'notes', 'createdAt'];
    const rows = byCampaign(s.leads, query).map((l) => cols.map((c) => csvCell(l[c])).join(','));
    return raw(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="leads.csv"' }, [cols.join(','), ...rows].join('\n'));
  });
  r('POST', '/api/conversions', ({ s, body }) => {
    if (!body.campaignId) throw invalid('Pick the product that sold');
    if (body.currency !== undefined && !/^[A-Za-z]{3}$/.test(String(body.currency).trim())) throw invalid('Use a 3-letter currency code such as USD');
    const currency = String(body.currency ?? 'USD').trim().toUpperCase();
    const c = { id: newId('cnv'), campaignId: body.campaignId, leadId: body.leadId ?? null, amount: body.amount ?? null, currency, source: 'manual', note: body.note ?? '', createdAt: now() };
    s.conversions.push(c);
    bumpToday(s, c.campaignId, 'conversions');
    if (c.amount) bumpToday(s, c.campaignId, 'revenue', c.amount);
    emit(s, 'conversion', { level: 'success', title: `Sale recorded${c.amount ? `: ${c.amount} ${c.currency}` : ''}`, campaignId: c.campaignId, data: { conversion: c } });
    return c;
  });

  r('GET', '/api/pages', ({ s, query }) => byCampaign(s.pages, query));
  r('GET', '/api/pages/:id', ({ s, params }) => {
    const p = find(s.pages, params.id, 'Page');
    return { ...p, html: p.html ?? pageHtml(p) };
  });
  r('PATCH', '/api/pages/:id', ({ s, params, body }) => {
    const p = find(s.pages, params.id, 'Page');
    for (const k of ['title', 'html', 'status']) if (k in body) p[k] = body[k];
    p.updatedAt = now();
    emit(s, 'page.saved', { title: `Page saved: ${p.title}`, campaignId: p.campaignId, data: { page: p } });
    return { ...p, html: p.html ?? pageHtml(p) };
  });
  // As server/http/routes/selling.ts: a signed ten-minute address that shows the page, drafts too, uncounted.
  r('POST', '/api/pages/:id/preview', ({ s, params }) => {
    const p = find(s.pages, params.id, 'Page');
    s.previews ??= new Map();
    const token = `${Math.ceil((Date.now() + PREVIEW_TTL_MS) / 1000).toString(36)}.${newId('pv').replace(/[^A-Za-z0-9]/g, '')}`;
    const expires = Date.now() + PREVIEW_TTL_MS;
    s.previews.set(token, { pageId: p.id, expires });
    return { url: `${p.url}?preview=${token}`, expiresAt: new Date(expires).toISOString() };
  });
  r('DELETE', '/api/pages/:id', ({ s, params }) => {
    find(s.pages, params.id, 'Page');
    s.pages = s.pages.filter((p) => p.id !== params.id);
    return ok;
  });
  r('GET', '/api/links', ({ s, query }) => byCampaign(s.links, query));
  // As POST /api/links on the real server (marketing createLink): public http(s) targets or our own existing /p/ pages.
  r('POST', '/api/links', ({ s, body }) => {
    if (!body || typeof body.campaignId !== 'string' || !body.campaignId) throw invalid('campaignId: Not a valid id');
    const raw = String(body.targetUrl ?? '').trim();
    if (!raw) throw invalid('targetUrl: Enter where the link should lead');
    if (raw.length > 2000) throw invalid('targetUrl: Too big: expected string to have <=2000 characters');
    if (!s.campaigns.some((c) => c.id === body.campaignId)) throw notFound('Campaign not found');
    let url;
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    } catch {
      url = null;
    }
    if (!url || !/^https?:$/.test(url.protocol) || !url.hostname.includes('.') && url.hostname !== new URL(s.baseUrl).hostname) {
      throw invalid(`Tracked links must point to an http(s) web address (got "${raw.slice(0, 120)}")`);
    }
    if (url.username || url.password) throw invalid('A tracked link must not contain a user name or password');
    const own = url.host === new URL(s.baseUrl).host;
    if (!own && PRIVATE_HOST.test(url.hostname)) throw invalid(`${url.hostname} is a private address and cannot be opened`);
    const slug = own ? /^\/p\/([a-z0-9][a-z0-9-]*)\/?$/.exec(url.pathname)?.[1] : undefined;
    if (slug && !s.pages.some((p) => p.slug === slug)) throw invalid(`There is no landing page at /p/${slug}; save the page before linking to it`);
    const code = Math.random().toString(36).slice(2, 9).replace(/[01lo]/g, 'x');
    const link = {
      id: newId('lnk'), campaignId: body.campaignId, code, targetUrl: url.toString(), label: String(body.label ?? '').trim().slice(0, 200),
      channel: channelSlug(body.channel) || 'other', clicks: 0, url: `${s.baseUrl}/r/${code}`, createdAt: now(),
    };
    s.links.unshift(link);
    return link;
  });
  r('DELETE', '/api/links/:id', ({ s, params }) => {
    find(s.links, params.id, 'Link');
    s.links = s.links.filter((l) => l.id !== params.id);
    return ok;
  });

  r('GET', '/api/accounts', ({ s }) => s.accounts);
  r('POST', '/api/accounts', ({ s, body }) => {
    if (!String(body.site ?? '').trim() || !String(body.username ?? '').trim()) throw invalid('A site and a username are required');
    const a = {
      id: newId('acc'), campaignId: body.campaignId ?? null, site: body.site, label: body.label ?? body.site, username: body.username,
      hasPassword: !!body.password, loginUrl: body.loginUrl ?? null, status: body.status ?? 'active', notes: body.notes ?? '',
      createdBy: 'owner', createdAt: now(), updatedAt: now(),
    };
    s.accounts.push(a);
    return a;
  });
  r('PATCH', '/api/accounts/:id', ({ s, params, body }) => {
    const a = find(s.accounts, params.id, 'Account');
    for (const k of ['campaignId', 'site', 'label', 'username', 'loginUrl', 'notes', 'status']) if (k in body) a[k] = body[k];
    if (body.password) a.hasPassword = true;
    a.updatedAt = now();
    return a;
  });
  r('DELETE', '/api/accounts/:id', ({ s, params }) => {
    find(s.accounts, params.id, 'Account');
    s.accounts = s.accounts.filter((a) => a.id !== params.id);
    return ok;
  });
  r('POST', '/api/accounts/:id/reveal', ({ s, params }) => {
    const a = find(s.accounts, params.id, 'Account');
    if (!a.hasPassword) throw new HttpError(409, 'conflict', 'No password stored');
    return { username: a.username, password: 'mock-only-password' };
  });

  r('GET', '/api/browser', ({ s }) => browserStatus(s));
  r('POST', '/api/browser/restart', ({ s }) => {
    s.browser.running = true;
    s.browser.lastError = null;
    s.browser.touch(true);
    return browserStatus(s);
  });
  r('POST', '/api/browser/control', ({ s, body }) => {
    if (body.control !== 'human' && body.control !== 'agent') throw invalid('control must be "human" or "agent"');
    s.control = body.control;
    s.browser.touch(true);
    emitStatus(s);
    return browserStatus(s);
  });
  r('POST', '/api/browser/clear', ({ s }) => {
    s.browser.goto('about:blank');
    return browserStatus(s);
  });

  r('GET', '/healthz', () => ok);
  // As server/http/routes/public.ts: only published pages, each view counted; with a valid preview token the owner
  // sees drafts too, uncounted and unindexed.
  r('GET', '/p/:slug', ({ s, params, query }) => {
    const p = s.pages.find((x) => x.slug === params.slug);
    const token = query.get('preview');
    if (p && previewOk(s, p, token)) {
      const headers = { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP, 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' };
      return raw(200, headers, previewHtml(p, token));
    }
    if (!p || p.status !== 'published') throw notFound('Page not found');
    if (query.get('thanks') !== '1') p.views++;
    return raw(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP, 'cache-control': 'no-store' }, p.html ?? pageHtml(p));
  });
  r('POST', '/p/:slug/lead', ({ s, params, body, query }) => {
    const p = s.pages.find((x) => x.slug === params.slug);
    const token = query.get('preview');
    if (p && previewOk(s, p, token)) {
      // A preview: checked like a real submission, but no lead is stored, counted or announced.
      if (!String(body?.email ?? '').trim() && !String(body?.phone ?? '').trim()) throw invalid('Please enter your email address or phone number.');
      return raw(303, { location: `/p/${p.slug}?preview=${encodeURIComponent(token)}&thanks=1`, 'x-robots-tag': 'noindex, nofollow' }, '');
    }
    if (!p || p.status !== 'published') throw notFound('This page does not exist or is no longer published.');
    const lead = {
      id: newId('led'), campaignId: p.campaignId, name: String(body.name ?? ''), email: String(body.email ?? ''), phone: '', message: String(body.message ?? ''),
      source: p.slug, status: 'new', value: null, notes: '', data: {}, createdAt: now(), updatedAt: now(),
    };
    s.leads.unshift(lead);
    p.submissions++;
    bumpToday(s, p.campaignId, 'leads');
    emit(s, 'lead.created', { level: 'success', title: `New lead: ${lead.name || lead.email}`, campaignId: p.campaignId, data: { lead } });
    return raw(303, { location: `/p/${p.slug}?thanks=1` }, '');
  });
  r('GET', '/r/:code', ({ s, params }) => {
    const l = s.links.find((x) => x.code === params.code);
    if (!l) throw notFound('Link not found');
    l.clicks++;
    bumpToday(s, l.campaignId, 'clicks');
    return raw(302, { location: `${l.targetUrl}${l.targetUrl.includes('?') ? '&' : '?'}utm_source=${encodeURIComponent(l.channel)}` }, '');
  });
  // As server/http/routes/tracking.ts: a sale reported by a shop or Zapier, authorised by the campaign's webhook key.
  r('POST', '/hook/conversion/:campaignId', ({ s, params, query, body }) => {
    const campaign = s.campaigns.find((c) => c.id === params.campaignId);
    if (!campaign) throw notFound('Unknown campaign');
    if ((query.get('key') ?? '') !== campaign.webhookKey) throw new HttpError(403, 'forbidden', 'Wrong webhook key');
    const blank = (v) => (v === '' || v === null ? undefined : v);
    const amountRaw = blank(body?.amount);
    const amount = amountRaw === undefined ? null : Number(amountRaw);
    if (amount !== null && (!Number.isFinite(amount) || amount < 0 || amount > 1e9)) throw invalid('amount: Expected a number from 0 to 1000000000');
    const currencyRaw = blank(body?.currency);
    if (currencyRaw !== undefined && !/^[A-Za-z]{3}$/.test(String(currencyRaw).trim())) throw invalid('currency: Use a 3-letter currency code');
    const email = blank(body?.email) === undefined ? undefined : String(body.email).trim().toLowerCase();
    const lead = email ? s.leads.find((l) => l.campaignId === campaign.id && l.email.trim().toLowerCase() === email) : null;
    const c = {
      id: newId('cnv'), campaignId: campaign.id, leadId: lead?.id ?? null, amount, currency: String(currencyRaw ?? 'USD').trim().toUpperCase(),
      source: 'webhook', note: String(blank(body?.note) ?? (email && !lead ? `Buyer ${email} (no matching lead)` : '')), createdAt: now(),
    };
    s.conversions.push(c);
    bumpToday(s, campaign.id, 'conversions');
    if (c.amount) bumpToday(s, campaign.id, 'revenue', c.amount);
    if (lead && lead.status !== 'won') {
      lead.status = 'won';
      if (lead.value === null && c.amount !== null) lead.value = c.amount;
      lead.updatedAt = now();
    }
    emit(s, 'conversion', { level: 'success', title: `Sale recorded${c.amount ? `: ${c.amount} ${c.currency}` : ''} (webhook)`, campaignId: campaign.id, data: { conversion: c } });
    return { ok: true };
  });
  r('GET', '/f/:id/:name', ({ s, params }) => {
    const f = s.files.find((x) => x.id === params.id && x.isPublic);
    if (!f) throw notFound('File not found');
    return raw(200, { 'content-type': 'text/plain; charset=utf-8' }, `Mock public asset ${f.name}\n`);
  });
  r('GET', '/t/c.gif', ({ s, query }) => {
    const cid = query.get('c');
    if (cid && s.campaigns.some((c) => c.id === cid)) {
      const amount = Number(query.get('v')) || null;
      const c = { id: newId('cnv'), campaignId: cid, leadId: null, amount, currency: 'USD', source: 'pixel', note: '', createdAt: now() };
      s.conversions.push(c);
      bumpToday(s, cid, 'conversions');
      emit(s, 'conversion', { level: 'success', title: 'Sale recorded (thank-you page)', campaignId: cid, data: { conversion: c } });
    }
    return raw(200, { 'content-type': 'image/gif', 'cache-control': 'no-store' }, GIF);
  });
}
