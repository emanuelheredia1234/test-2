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
const PAGE_CSP = "sandbox allow-forms allow-popups; default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; form-action 'self'";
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
    const c = { id: newId('cnv'), campaignId: body.campaignId, leadId: body.leadId ?? null, amount: body.amount ?? null, currency: body.currency ?? 'USD', source: 'manual', note: body.note ?? '', createdAt: now() };
    s.conversions.push(c);
    bumpToday(s, c.campaignId, 'conversions');
    if (c.amount) bumpToday(s, c.campaignId, 'revenue', c.amount);
    emit(s, 'conversion', { level: 'success', title: `Sale recorded${c.amount ? `: $${c.amount}` : ''}`, campaignId: c.campaignId, data: { conversion: c } });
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
  r('DELETE', '/api/pages/:id', ({ s, params }) => {
    find(s.pages, params.id, 'Page');
    s.pages = s.pages.filter((p) => p.id !== params.id);
    return ok;
  });
  r('GET', '/api/links', ({ s, query }) => byCampaign(s.links, query));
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
  r('GET', '/p/:slug', ({ s, params }) => {
    const p = s.pages.find((x) => x.slug === params.slug);
    if (!p) throw notFound('Page not found');
    p.views++;
    return raw(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP }, p.html ?? pageHtml(p));
  });
  r('POST', '/p/:slug/lead', ({ s, params, body }) => {
    const p = s.pages.find((x) => x.slug === params.slug);
    if (!p) throw notFound('Page not found');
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
