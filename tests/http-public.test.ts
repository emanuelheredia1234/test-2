import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Campaign } from '../shared/types';
import { createHttpServer, type HttpServer } from '../server/http/app';
import { MAX_PIXEL_CONVERSIONS_PER_DAY } from '../server/http/routes/tracking';
import { badRequest } from '../server/util/errors';
import { createTestDeps, type TestDeps } from './fakes';

const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

let deps: TestDeps;
let http: HttpServer;
let base: string;
let campaign: Campaign;
let webDir: string;

beforeAll(async () => {
  deps = await createTestDeps();
  webDir = mkdtempSync(path.join(os.tmpdir(), 'rainmaker-web-'));
  mkdirSync(path.join(webDir, 'assets'));
  writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>Rainmaker</title><div id="root"></div>');
  writeFileSync(path.join(webDir, 'assets', 'app-3f9a1c.js'), 'console.log("app")');
  writeFileSync(path.join(webDir, 'manifest.webmanifest'), '{"name":"Rainmaker"}');
  deps.config.webDir = webDir;
  http = createHttpServer(deps);
  base = `http://127.0.0.1:${await http.listen(0, '127.0.0.1')}`;
  campaign = await deps.repos.campaigns.create({ name: 'Widget', status: 'active' });
});

afterAll(async () => {
  await http.close();
  await deps.close();
});

describe('landing pages and lead forms', () => {
  beforeAll(async () => {
    await deps.repos.pages.create({ campaignId: campaign.id, slug: 'widget', title: 'Widget', html: '<html><body><h1>Buy Widget</h1></body></html>', status: 'published' });
    await deps.repos.pages.create({ campaignId: campaign.id, slug: 'draft-page', title: 'Draft', html: '<html>draft</html>' });
  });

  it('renders published pages sandboxed, 404 otherwise', async () => {
    const res = await fetch(`${base}/p/widget`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Buy Widget');
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    expect(res.headers.get('content-security-policy')).toMatch(/^sandbox allow-forms allow-scripts/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('cache-control')).toBe('no-store');

    const head = await fetch(`${base}/p/widget`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    for (const slug of ['draft-page', 'missing', 'Bad%20Slug']) {
      const miss = await fetch(`${base}/p/${slug}`);
      expect(miss.status, slug).toBe(404);
      expect(miss.headers.get('content-type')).toMatch(/^text\/html/);
      expect(await miss.text()).toContain('Page not found');
    }
  });

  it('accepts form posts (303 back to the page) and JSON posts, with CORS', async () => {
    const form = await fetch(`${base}/p/widget/lead`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'Ann', email: 'ann@example.com', company_website: '' }).toString(),
    });
    expect(form.status).toBe(303);
    expect(form.headers.get('location')).toBe('/p/widget?thanks=1');
    expect(form.headers.get('access-control-allow-origin')).toBe('*');

    const json = await fetch(`${base}/p/widget/lead`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://elsewhere.example' },
      body: JSON.stringify({ name: 'Bob', email: 'bob@example.com' }),
    });
    expect(json.status).toBe(200);
    expect(await json.json()).toEqual({ ok: true });
    expect(json.headers.get('access-control-allow-origin')).toBe('*');

    const multipart = new FormData();
    multipart.append('name', 'Cy');
    multipart.append('email', 'cy@example.com');
    const mp = await fetch(`${base}/p/widget/lead`, { method: 'POST', redirect: 'manual', body: multipart });
    expect(mp.status).toBe(303);

    const leads = await deps.repos.leads.list({ campaignId: campaign.id });
    expect(leads.map((l) => l.email).sort()).toEqual(['ann@example.com', 'bob@example.com', 'cy@example.com']);

    const preflight = await fetch(`${base}/p/widget/lead`, { method: 'OPTIONS', headers: { origin: 'https://elsewhere.example', 'access-control-request-method': 'POST' } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');
    expect((await fetch(`${base}/api/settings`, { method: 'OPTIONS' })).headers.get('access-control-allow-origin')).toBeNull();
  });

  it('reports unknown pages and invalid submissions in the caller’s format', async () => {
    const missingJson = await fetch(`${base}/p/missing/lead`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"a@b.co"}' });
    expect(missingJson.status).toBe(404);
    expect((await missingJson.json()).code).toBe('not_found');

    const original = deps.marketing.submitLead;
    deps.marketing.submitLead = async () => {
      throw badRequest('Please give an email address or a phone number.');
    };
    const invalidForm = await fetch(`${base}/p/widget/lead`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=x' });
    const invalidJson = await fetch(`${base}/p/widget/lead`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"x"}' });
    deps.marketing.submitLead = original;
    expect(invalidForm.status).toBe(400);
    const page = await invalidForm.text();
    expect(page).toContain('Please give an email address or a phone number.');
    expect(page).toContain('href="/p/widget"');
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({ error: 'Please give an email address or a phone number.', code: 'invalid' });
  });
});

describe('tracked links and public files', () => {
  it('redirects tracked links', async () => {
    const link = await deps.repos.links.create({ campaignId: campaign.id, targetUrl: 'https://widget.example.com/buy?utm_source=x', channel: 'reddit' });
    const res = await fetch(`${base}/r/${link.code}`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://widget.example.com/buy?utm_source=x');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await fetch(`${base}/r/zzzzzzz`, { redirect: 'manual' })).status).toBe(404);
  });

  it('serves public files only, inline for media and as attachment otherwise', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const image = await deps.repos.files.create({ campaignId: campaign.id, name: 'hero image.png', mime: 'image/png', kind: 'asset', isPublic: true, data: png });
    const res = await fetch(`${base}/f/${image.id}/${encodeURIComponent(image.name)}`);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(png)).toBe(true);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('content-disposition')).toMatch(/^inline; filename="hero image.png"/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe('sandbox');

    const partial = await fetch(`${base}/f/${image.id}/x.png`, { headers: { range: 'bytes=0-3' } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(`bytes 0-3/${png.length}`);
    expect(Buffer.from(await partial.arrayBuffer()).equals(png.subarray(0, 4))).toBe(true);

    const html = await deps.repos.files.create({ campaignId: campaign.id, name: 'page.html', mime: 'text/html', kind: 'asset', isPublic: true, data: Buffer.from('<script>alert(1)</script>') });
    const download = await fetch(`${base}/f/${html.id}/page.html`);
    expect(download.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(download.headers.get('content-security-policy')).toBe('sandbox');

    const secret = await deps.repos.files.create({ campaignId: campaign.id, name: 'private.pdf', mime: 'application/pdf', isPublic: false, data: Buffer.from('%PDF') });
    expect((await fetch(`${base}/f/${secret.id}/private.pdf`)).status).toBe(404);
  });
});

describe('conversion webhook and pixel', () => {
  it('records webhook sales with a valid key and matches leads by email', async () => {
    const lead = await deps.repos.leads.create({ campaignId: campaign.id, name: 'Dee', email: 'dee@example.com' });
    const url = `${base}/hook/conversion/${campaign.id}?key=${campaign.webhookKey}`;
    const ok = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ amount: 49, currency: 'usd', email: 'DEE@example.com', extra: 'ignored' }) });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    const form = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'amount=12.50&note=zapier' });
    expect(form.status).toBe(200);

    const conversions = await deps.repos.conversions.list({ campaignId: campaign.id });
    const webhook = conversions.filter((c) => c.source === 'webhook');
    expect(webhook.map((c) => c.amount).sort()).toEqual([12.5, 49]);
    expect(webhook.find((c) => c.amount === 49)).toMatchObject({ leadId: lead.id, currency: 'USD' });

    const wrongKey = await fetch(`${base}/hook/conversion/${campaign.id}?key=nope`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(wrongKey.status).toBe(403);
    expect((await wrongKey.json()).code).toBe('forbidden');
    expect((await fetch(`${base}/hook/conversion/cmp_missing?key=x`, { method: 'POST' })).status).toBe(404);
    const invalid = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"amount":"lots"}' });
    expect(invalid.status).toBe(400);
  });

  it('counts at most one pixel conversion per visitor per campaign per day', async () => {
    const pixel = (ua: string, c = campaign.id) => fetch(`${base}/t/c.gif?c=${c}&v=19.99`, { headers: { 'user-agent': ua } });
    const first = await pixel(BROWSER_UA);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('image/gif');
    expect((await first.arrayBuffer()).byteLength).toBe(43);
    await pixel(BROWSER_UA);
    await pixel('Googlebot/2.1 (+http://www.google.com/bot.html)');
    expect((await pixel(BROWSER_UA, 'cmp_missing')).status).toBe(200);
    expect((await fetch(`${base}/t/c.gif`)).status).toBe(200);
    await pixel(`${BROWSER_UA} Edg/140.0`);

    const pixels = (await deps.repos.conversions.list({ campaignId: campaign.id })).filter((c) => c.source === 'pixel');
    expect(pixels).toHaveLength(2);
    expect(pixels[0]!.amount).toBe(19.99);
    expect(await deps.repos.kv.get('pixel-seen')).toMatchObject({ keys: expect.any(Array) });
  });

  it('caps pixel conversions per campaign per day, whatever user agents and addresses a forger rotates', async () => {
    const other = await deps.repos.campaigns.create({ name: 'Pixel cap', status: 'active' });
    const hit = (i: number) =>
      fetch(`${base}/t/c.gif?c=${other.id}&v=999999999`, { headers: { 'user-agent': `${BROWSER_UA} r${i}`, 'x-forwarded-for': `198.51.${i >> 8}.${i & 255}` } });
    for (let i = 0; i < MAX_PIXEL_CONVERSIONS_PER_DAY + 15; i++) expect((await hit(i)).status).toBe(200);
    const pixels = (await deps.repos.conversions.list({ campaignId: other.id })).filter((c) => c.source === 'pixel');
    expect(pixels).toHaveLength(MAX_PIXEL_CONVERSIONS_PER_DAY);
    const stored = await deps.repos.kv.get<{ keys: string[] }>('pixel-seen');
    expect(stored!.keys.filter((k) => k.startsWith(`${other.id}:`))).toHaveLength(MAX_PIXEL_CONVERSIONS_PER_DAY);
  });
});

describe('dashboard', () => {
  it('serves the SPA with caching rules and security headers', async () => {
    expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ ok: true });

    for (const route of ['/', '/results', '/more/settings']) {
      const res = await fetch(`${base}${route}`, { headers: { accept: 'text/html' } });
      expect(res.status, route).toBe(200);
      expect(await res.text()).toContain('<div id="root">');
      expect(res.headers.get('cache-control')).toBe('no-cache');
      expect(res.headers.get('content-security-policy')).toContain("connect-src 'self' ws: wss:");
      expect(res.headers.get('referrer-policy')).toBe('same-origin');
      expect(res.headers.get('x-frame-options')).toBeNull();
    }
    const asset = await fetch(`${base}/assets/app-3f9a1c.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect((await fetch(`${base}/manifest.webmanifest`)).headers.get('cache-control')).toBe('no-cache');
    expect((await fetch(`${base}/assets/missing-123.js`)).status).toBe(404);
    const api = await fetch(`${base}/api/nothing-here`, { headers: { accept: 'text/html' } });
    expect(api.status).toBe(401);
    expect(api.headers.get('content-type')).toMatch(/json/);
  });

  it('explains a missing build', async () => {
    deps.config.webDir = path.join(webDir, 'not-built');
    const res = await fetch(`${base}/`, { headers: { accept: 'text/html' } });
    deps.config.webDir = webDir;
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('npm run build');
  });
});
