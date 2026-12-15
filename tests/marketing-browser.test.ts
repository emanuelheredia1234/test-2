import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Campaign } from '../shared/types';
import type { MarketingService } from '../server/deps';
import { createMarketingService } from '../server/marketing';
import { HttpError } from '../server/util/errors';
import { FakeBrain } from './fakes';
import { createTestBase, type TestBase } from './helpers';

/**
 * The lead-form contract in a real browser: the page is served with the sandbox CSP exactly as the public route does
 * (a minimal stand-in for server/http), so this checks that forms still post, the redirect lands on the thank-you
 * view and the injected helper behaves.
 */
const CHROMIUM = process.env.TEST_CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Audit</title></head><body>
<h1>Get a free audit</h1>
<form data-lead-form id="lead">
  <input name="name" placeholder="Name">
  <input name="email" type="email" placeholder="Email">
  <input name="phone" placeholder="Phone">
  <select name="plan"><option>Starter</option><option selected>Pro</option></select>
  <button type="submit">Send</button>
</form>
<p data-thanks style="display:none" id="thanks">Thanks, we will be in touch today.</p>
</body></html>`;

const DYNAMIC_PAGE = `<!doctype html><html><head><title>Dynamic</title></head><body>
<main id="root"></main>
<script>
  document.addEventListener('DOMContentLoaded', function () {
    var f = document.createElement('form');
    f.setAttribute('data-lead-form', '');
    f.innerHTML = '<input name="email" type="email"><button>Go</button>';
    document.getElementById('root').appendChild(f);
  });
</script>
</body></html>`;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (body += chunk));
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

/** Just enough of the public routes: GET /p/:slug and POST /p/:slug/lead (form posts → 303 to ?thanks=1). */
function startServer(svc: () => MarketingService): Promise<{ base: string; close(): Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const info = { ip: req.socket.remoteAddress ?? '', userAgent: req.headers['user-agent'] ?? '', referrer: '', query: Object.fromEntries(url.searchParams) };
    const lead = /^\/p\/([a-z0-9-]+)\/lead$/.exec(url.pathname);
    const view = /^\/p\/([a-z0-9-]+)$/.exec(url.pathname);
    try {
      if (req.method === 'POST' && lead) {
        const fields: Record<string, string> = {};
        for (const [k, v] of new URLSearchParams(await readBody(req))) fields[k] = fields[k] ? `${fields[k]}, ${v}` : v;
        const saved = await svc().submitLead(lead[1]!, fields, info);
        if (!saved) throw new HttpError(404, 'not_found', 'no page');
        res.writeHead(303, { location: `/p/${lead[1]}?thanks=1` }).end();
      } else if (req.method === 'GET' && view) {
        const page = await svc().renderPage(view[1]!, info);
        if (!page) res.writeHead(404).end('not found');
        else res.writeHead(200, page.headers).end(page.html);
      } else {
        res.writeHead(404).end('not found');
      }
    } catch (err) {
      res.writeHead(err instanceof HttpError ? err.status : 500, { 'content-type': 'text/plain' }).end(String(err));
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ base: `http://127.0.0.1:${port}`, close: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}

describe.skipIf(!existsSync(CHROMIUM))('landing pages in a real browser', () => {
  let browser: Browser;
  let server: { base: string; close(): Promise<void> };
  let t: TestBase;
  let svc: MarketingService;
  let campaign: Campaign;
  let context: BrowserContext;
  let page: Page;

  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: CHROMIUM, headless: true, args: ['--no-sandbox'] });
    server = await startServer(() => svc);
  });
  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });
  beforeEach(async () => {
    t = await createTestBase();
    svc = createMarketingService({ ...t, brain: new FakeBrain(), publicBaseUrl: () => server.base });
    campaign = await t.repos.campaigns.create({ name: 'Audits', status: 'active' });
    context = await browser.newContext({ userAgent: UA });
    page = await context.newPage();
  });
  afterEach(async () => {
    await context.close();
    await t.close();
  });

  it('posts the form with attribution, lands on the thank-you view and stays sandboxed', async () => {
    const saved = await svc.savePage({ campaignId: campaign.id, slug: 'audit', title: 'Audit', html: PAGE, publish: true });
    await page.goto(`${server.base}/p/audit?ch=newsletter&l=abc1234`);

    expect(await page.evaluate(() => window.origin)).toBe('null');
    expect(
      await page.evaluate(() => {
        try {
          void document.cookie;
          return 'readable';
        } catch {
          return 'blocked';
        }
      }),
    ).toBe('blocked');
    expect(await page.$eval('#lead', (f) => [f.getAttribute('method'), f.getAttribute('action')])).toEqual(['post', '/p/audit/lead']);
    expect(await page.$eval('input[name="ch"]', (el) => (el as HTMLInputElement).value)).toBe('newsletter');
    // The honeypot is moved off-screen (bots still see and fill it).
    expect(await page.$eval('input[name="company_website"]', (el) => el.getBoundingClientRect().right <= 0)).toBe(true);
    expect(await page.isVisible('#thanks')).toBe(false);

    await page.fill('input[name="name"]', 'Ada Lovelace');
    await page.fill('input[name="email"]', 'ada@example.com');
    await Promise.all([page.waitForURL(/\/p\/audit\?thanks=1$/), page.click('button[type="submit"]')]);

    expect(await page.isVisible('#thanks')).toBe(true);
    expect(await page.isVisible('#lead')).toBe(false);
    const leads = await t.repos.leads.list();
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ name: 'Ada Lovelace', email: 'ada@example.com', source: 'newsletter' });
    expect(leads[0]!.data).toEqual({ plan: 'Pro', channel: 'newsletter', link: 'abc1234', page: 'audit' });
    expect(await t.repos.pages.get(saved.id)).toMatchObject({ views: 1, submissions: 1 });
  });

  it('asks for an email or phone before posting', async () => {
    await svc.savePage({ campaignId: campaign.id, slug: 'audit', title: 'Audit', html: PAGE, publish: true });
    await page.goto(`${server.base}/p/audit`);
    await page.fill('input[name="name"]', 'No Contact');
    await page.click('button[type="submit"]');
    await page.waitForTimeout(300);
    expect(page.url()).toBe(`${server.base}/p/audit`);
    expect(await page.$eval('input[name="email"]', (el) => (el as HTMLInputElement).validationMessage)).toMatch(/email address or phone/);
    expect(await t.repos.leads.list()).toHaveLength(0);

    await page.fill('input[name="phone"]', '+1 555 010 2030');
    await Promise.all([page.waitForURL(/thanks=1$/), page.click('button[type="submit"]')]);
    expect((await t.repos.leads.list())[0]).toMatchObject({ phone: '+1 555 010 2030', source: 'audit' });
  });

  it('wires forms created by page scripts and shows a default thank-you note', async () => {
    await svc.savePage({ campaignId: campaign.id, slug: 'dynamic', title: 'Dynamic', html: DYNAMIC_PAGE, publish: true });
    await page.goto(`${server.base}/p/dynamic?utm_source=Reddit`);
    await page.fill('input[name="email"]', 'grace@example.com');
    await Promise.all([page.waitForURL(/\/p\/dynamic\?thanks=1$/), page.click('button')]);
    expect(await page.textContent('[data-thanks]')).toContain('Thank you');
    expect(await page.isVisible('[data-thanks]')).toBe(true);
    expect((await t.repos.leads.list())[0]).toMatchObject({ email: 'grace@example.com', source: 'reddit' });
  });
});
