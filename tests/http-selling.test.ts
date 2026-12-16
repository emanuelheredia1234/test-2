import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PagePreview } from '../shared/api';
import type { Campaign, LandingPageDetail, TrackedLink } from '../shared/types';
import { createHttpServer, type HttpServer } from '../server/http/app';
import { createMarketingService } from '../server/marketing';
import { createPreviewToken, PREVIEW_TTL_MS } from '../server/marketing/preview';
import { createTestDeps, type TestDeps } from './fakes';

/** Dashboard routes on top of the real marketing service: tracked links and owner previews of landing pages. */

const PASSWORD = 'admin-password-123';
const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
const doc = (body: string) => `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`;
const FORM_PAGE = doc('<h1>Draft offer</h1><form data-lead-form><input name="email"><button>Send</button></form><div data-thanks hidden>Thanks!</div>');

let deps: TestDeps;
let http: HttpServer;
let base: string;
let cookie: string;
let campaign: Campaign;

beforeAll(async () => {
  deps = await createTestDeps();
  deps.config.adminPassword = PASSWORD;
  deps.marketing = createMarketingService({ ...deps, publicBaseUrl: deps.publicBaseUrl });
  http = createHttpServer(deps);
  base = `http://127.0.0.1:${await http.listen(0, '127.0.0.1')}`;
  const login = await call('POST', '/api/auth/login', { password: PASSWORD }, { cookie: '' });
  cookie = login.headers.getSetCookie().find((c) => c.startsWith('rm_session='))!.split(';')[0]!;
  campaign = await deps.repos.campaigns.create({ name: 'Widget', status: 'active' });
});

afterAll(async () => {
  await http.close();
  await deps.close();
});

async function call(method: string, path: string, body?: unknown, opts: { cookie?: string; csrf?: boolean } = {}): Promise<Response> {
  const headers: Record<string, string> = { cookie: opts.cookie ?? cookie };
  if (opts.csrf !== false) headers['x-requested-with'] = 'rainmaker';
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
}

async function json<T = any>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
  const res = await call(method, path, body);
  const data = await res.json();
  expect(res.status, `${method} ${path} → ${JSON.stringify(data)}`).toBe(status);
  return data as T;
}

const visitRows = async (refId: string) =>
  (await deps.db.query<{ n: number }>('SELECT count(*)::int AS n FROM visits WHERE ref_id = $1', [refId]))[0]!.n;

/** The public route as a visitor (or the dashboard's sandboxed iframe) requests it: no cookie. */
const visit = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { redirect: 'manual', ...init, headers: { 'user-agent': CHROME, ...(init.headers as Record<string, string>) } });

describe('POST /api/links', () => {
  it('creates a tracked link with the marketing service rules', async () => {
    const link = await json<TrackedLink>('POST', '/api/links', {
      campaignId: campaign.id,
      targetUrl: '  widget.example.com/pricing  ',
      label: '  Spring newsletter  ',
      channel: 'Newsletter',
      junk: true,
    });
    expect(link).toMatchObject({
      campaignId: campaign.id,
      targetUrl: 'https://widget.example.com/pricing',
      label: 'Spring newsletter',
      channel: 'newsletter',
      clicks: 0,
      url: `http://localhost:5000/r/${link.code}`,
    });
    expect(link).not.toHaveProperty('junk');
    expect((await json<TrackedLink[]>('GET', `/api/links?campaignId=${campaign.id}`)).map((l) => l.id)).toContain(link.id);
    const noChannel = await json<TrackedLink>('POST', '/api/links', { campaignId: campaign.id, targetUrl: 'https://widget.example.com' });
    expect(noChannel.channel).toBe('other');
  });

  it('links to the owner’s own landing pages only when they exist', async () => {
    await deps.repos.pages.create({ campaignId: campaign.id, slug: 'spring-offer', title: 'Spring', html: doc('<h1>Spring</h1>'), status: 'published' });
    const own = await json<TrackedLink>('POST', '/api/links', { campaignId: campaign.id, targetUrl: 'http://localhost:5000/p/spring-offer', channel: 'facebook' });
    expect(own.targetUrl).toBe('http://localhost:5000/p/spring-offer');
    const missing = await json('POST', '/api/links', { campaignId: campaign.id, targetUrl: 'http://localhost:5000/p/nope' }, 400);
    expect(missing.error).toMatch(/no landing page at \/p\/nope/);
  });

  it('applies the destination guard and validates the body', async () => {
    for (const targetUrl of ['http://127.0.0.1/admin', 'http://169.254.169.254/latest/meta-data', 'http://10.0.0.5/x', 'http://intranet.local/x', 'ftp://files.example.com/a', 'javascript:alert(1)', 'https://user:pw@widget.example.com/']) {
      const res = await json('POST', '/api/links', { campaignId: campaign.id, targetUrl }, 400);
      expect(res.code, targetUrl).toBe('invalid');
    }
    expect((await json('POST', '/api/links', { campaignId: campaign.id, targetUrl: '' }, 400)).error).toMatch(/targetUrl/);
    expect((await json('POST', '/api/links', { targetUrl: 'https://widget.example.com' }, 400)).error).toMatch(/campaignId/);
    expect((await json('POST', '/api/links', { campaignId: 'cmp_missing', targetUrl: 'https://widget.example.com' }, 404)).code).toBe('not_found');
    expect((await json('POST', '/api/links', { campaignId: campaign.id, targetUrl: `https://widget.example.com/${'a'.repeat(2001)}` }, 400)).code).toBe('invalid');
  });

  it('needs a session and the CSRF header', async () => {
    const body = { campaignId: campaign.id, targetUrl: 'https://widget.example.com' };
    expect((await call('POST', '/api/links', body, { cookie: '' })).status).toBe(401);
    expect((await call('POST', '/api/links', body, { csrf: false })).status).toBe(403);
    const crossSite = await fetch(`${base}/api/links`, {
      method: 'POST',
      headers: { cookie, 'x-requested-with': 'rainmaker', 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify(body),
    });
    expect(crossSite.status).toBe(403);
  });
});

describe('owner previews of landing pages', () => {
  let draft: LandingPageDetail;
  let live: LandingPageDetail;

  beforeAll(async () => {
    draft = await deps.repos.pages.create({ campaignId: campaign.id, slug: 'secret-draft', title: 'Draft', html: FORM_PAGE });
    live = await deps.repos.pages.create({ campaignId: campaign.id, slug: 'live-page', title: 'Live', html: FORM_PAGE, status: 'published' });
  });

  const mint = (pageId: string) => json<PagePreview>('POST', `/api/pages/${pageId}/preview`);
  const query = (url: string) => new URL(url).search;

  it('mints a ten-minute address for one page, only for the signed-in owner', async () => {
    const before = Date.now();
    const preview = await mint(draft.id);
    expect(preview.url).toMatch(/^http:\/\/localhost:5000\/p\/secret-draft\?preview=[0-9a-z]+\.[A-Za-z0-9_-]{43}$/);
    const ttl = Date.parse(preview.expiresAt) - before;
    expect(ttl).toBeGreaterThan(PREVIEW_TTL_MS - 5_000);
    expect(ttl).toBeLessThanOrEqual(PREVIEW_TTL_MS + 1_000);
    expect((await call('POST', `/api/pages/${draft.id}/preview`, undefined, { cookie: '' })).status).toBe(401);
    expect((await call('POST', `/api/pages/${draft.id}/preview`, undefined, { csrf: false })).status).toBe(403);
    expect((await json('POST', '/api/pages/pg_missing/preview', undefined, 404)).code).toBe('not_found');
  });

  it('serves a draft with a valid token, uncounted and unindexed', async () => {
    const preview = await mint(draft.id);
    const res = await visit(`/p/secret-draft${query(preview.url)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-security-policy')).toMatch(/^sandbox allow-forms allow-scripts/);
    const html = await res.text();
    expect(html).toContain('Draft offer');
    // The form posts back to the preview lead route, keeping the token.
    expect(html).toContain(`action="/p/secret-draft/lead?preview=${encodeURIComponent(new URL(preview.url).searchParams.get('preview')!)}"`);
    expect((await deps.repos.pages.get(draft.id))!.views).toBe(0);
    expect(await visitRows(draft.id)).toBe(0);
  });

  it('records no visit when the owner previews a published page', async () => {
    const preview = await mint(live.id);
    expect((await visit(`/p/live-page${query(preview.url)}`)).status).toBe(200);
    expect((await deps.repos.pages.get(live.id))!.views).toBe(0);
    expect(await visitRows(live.id)).toBe(0);
    const normal = await visit('/p/live-page');
    expect(normal.status).toBe(200);
    expect(normal.headers.get('x-robots-tag')).toBeNull();
    expect((await deps.repos.pages.get(live.id))!.views).toBe(1);
  });

  it('behaves exactly as before with a missing, forged, expired or foreign token', async () => {
    const forPublished = new URL((await mint(live.id)).url).searchParams.get('preview')!;
    const [expires, sig] = forPublished.split('.') as [string, string];
    const expired = createPreviewToken(deps.box, draft, Date.now() - PREVIEW_TTL_MS - 1000).token;
    const farFuture = `${Math.ceil((Date.now() + 24 * 3600_000) / 1000).toString(36)}.${sig}`;
    const flipped = `${expires}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
    const otherKey = createPreviewToken({ ...deps.box, hmac: () => 'x'.repeat(43) }, draft).token;
    for (const token of ['', 'abc', forPublished, expired, farFuture, flipped, otherKey, `${forPublished}x`]) {
      const res = await visit(`/p/secret-draft?preview=${encodeURIComponent(token)}`);
      expect(res.status, token).toBe(404);
      expect(res.headers.get('x-robots-tag')).toBeNull();
      expect(await res.text()).toContain('Page not found');
    }
    // A token of another page does not turn a published page into an uncounted preview either.
    const draftToken = new URL((await mint(draft.id)).url).searchParams.get('preview')!;
    const views = (await deps.repos.pages.get(live.id))!.views;
    const res = await visit(`/p/live-page?preview=${draftToken}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-robots-tag')).toBeNull();
    expect((await deps.repos.pages.get(live.id))!.views).toBe(views + 1);
  });

  it('no longer opens a page that was deleted and replaced under the same slug', async () => {
    const temp = await deps.repos.pages.create({ campaignId: campaign.id, slug: 'reused', title: 'Old', html: FORM_PAGE });
    const token = new URL((await mint(temp.id)).url).searchParams.get('preview')!;
    expect((await visit(`/p/reused?preview=${token}`)).status).toBe(200);
    await deps.repos.pages.delete(temp.id);
    await deps.repos.pages.create({ campaignId: campaign.id, slug: 'reused', title: 'New', html: FORM_PAGE });
    expect((await visit(`/p/reused?preview=${token}`)).status).toBe(404);
  });

  it('runs the lead form of a preview without creating a lead', async () => {
    const token = new URL((await mint(draft.id)).url).searchParams.get('preview')!;
    const leadsBefore = (await deps.repos.leads.list({})).length;
    const form = await visit(`/p/secret-draft/lead?preview=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'null' },
      body: 'email=owner%40example.com&name=Owner',
    });
    expect(form.status).toBe(303);
    expect(form.headers.get('location')).toBe(`/p/secret-draft?preview=${token}&thanks=1`);
    expect(form.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const thanks = await visit(form.headers.get('location')!);
    expect(thanks.status).toBe(200);
    expect(await thanks.text()).toContain('[data-lead-form]{display:none!important}');

    const asJson = await visit(`/p/secret-draft/lead?preview=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ email: 'owner@example.com' }),
    });
    expect(await asJson.json()).toEqual({ ok: true, preview: true });
    // Validation still answers like it does for visitors.
    const invalid = await visit(`/p/secret-draft/lead?preview=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ name: 'No contact' }),
    });
    expect(invalid.status).toBe(400);

    const liveToken = new URL((await mint(live.id)).url).searchParams.get('preview')!;
    const onLive = await visit(`/p/live-page/lead?preview=${liveToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=owner%40example.com',
    });
    expect(onLive.status).toBe(303);
    expect((await deps.repos.leads.list({})).length).toBe(leadsBefore);
    expect((await deps.repos.pages.get(live.id))!.submissions).toBe(0);
    expect((await deps.repos.events.list({ types: ['lead.created'] })).length).toBe(0);
  });

  it('treats a lead post with a bad token as an ordinary visitor submission', async () => {
    const draftToken = new URL((await mint(draft.id)).url).searchParams.get('preview')!;
    // On a draft: not found, as before.
    const onDraft = await visit('/p/secret-draft/lead?preview=0.' + 'A'.repeat(43), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=visitor%40example.com',
    });
    expect(onDraft.status).toBe(404);
    // On a published page with another page's token: a real lead, the usual redirect.
    const onLive = await visit(`/p/live-page/lead?preview=${draftToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=visitor%40example.com',
    });
    expect(onLive.status).toBe(303);
    expect(onLive.headers.get('location')).toBe('/p/live-page?thanks=1');
    const leads = await deps.repos.leads.list({ campaignId: campaign.id });
    expect(leads.map((l) => l.email)).toContain('visitor@example.com');
  });
});
