import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Campaign } from '../shared/types';
import type { IngestService } from '../server/deps';
import { createIngestService } from '../server/ingest';
import { fairShares } from '../server/ingest/brief';
import { linkScore } from '../server/ingest/crawl';
import { createResearchService } from '../server/research';
import { BudgetExceededError } from '../server/util/errors';
import { FakeBrain } from './fakes';
import { createTestBase, type TestBase } from './helpers';

// ───────────────────────────────────────────────────────────── fixtures

type Handler = (url: URL) => Response | Promise<Response>;

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

function redirected(res: Response, finalUrl: string): Response {
  Object.defineProperty(res, 'url', { value: finalUrl });
  return res;
}

/** In-memory network that records the order of requests and the highest number in flight at once. */
function fakeNetwork(routes: Record<string, Handler | string>) {
  const calls: string[] = [];
  let inFlight = 0;
  const stats = { maxInFlight: 0 };
  const fetcher = async (url: string): Promise<Response> => {
    calls.push(url);
    inFlight++;
    stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
    try {
      await new Promise((r) => setTimeout(r, 1));
      const route = routes[url];
      if (route === undefined) return html('<h1>Not found</h1>', 404);
      return typeof route === 'string' ? html(route) : await route(new URL(url));
    } finally {
      inFlight--;
    }
  };
  return { fetcher, calls, stats };
}

function page(title: string, body: string): string {
  return `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
}

/** A small bakery site: home links to everything a crawler should and should not read. */
function bakerySite(): Record<string, Handler | string> {
  return {
    'https://shop.test/': page(
      'Crusty Bakery',
      `<nav><a href="/blog/how-we-bake">Our blog post</a> <a href="/login">Log in</a> <a href="/privacy">Privacy</a>
       <a href="/about-us">About us</a> <a href="https://other.test/pricing">Partner pricing</a> <a href="/pricing">Pricing</a>
       <a href="/features">Features</a> <a href="/assets/logo.png">Logo</a> <a href="/contact">Contact</a>
       <a href="/broken">Plans</a> <a href="/blog">Blog</a></nav>
       <main><h1>Fresh sourdough delivered</h1><p>Sourdough baked at night and delivered before breakfast.</p></main>`,
    ),
    'https://shop.test/pricing': page('Pricing', '<h1>Pricing</h1><p>Weekly loaf subscription: $12 per week.</p>'),
    'https://shop.test/features': page('Features', '<h1>Features</h1><p>Pick your delivery day.</p><a href="/faq">FAQ</a>'),
    'https://shop.test/about-us': page('About', '<h1>About us</h1><p>Family bakery since 1990.</p>'),
    'https://shop.test/faq': page('FAQ', '<h1>FAQ</h1><p>Can I pause? Yes, any week.</p>'),
    'https://shop.test/contact': page('Contact', '<h1>Contact</h1><p>Call us.</p>'),
    'https://shop.test/broken': () => html('error', 500),
  };
}

// ───────────────────────────────────────────────────────────── setup

let base: TestBase;
let brain: FakeBrain;
let campaign: Campaign;

function ingestWith(routes: Record<string, Handler | string>) {
  const net = fakeNetwork(routes);
  const deps = { brain, settings: base.settings, config: base.config, fetcher: net.fetcher };
  const ingest: IngestService = createIngestService({ ...deps, repos: base.repos, research: createResearchService(deps) });
  return { ingest, net };
}

beforeAll(async () => {
  base = await createTestBase();
});
afterAll(async () => {
  await base.close();
});
beforeEach(async () => {
  brain = new FakeBrain();
  campaign = await base.repos.campaigns.create({ name: 'Crusty Bakery', goal: 'start a weekly loaf subscription', notes: 'Never promise same-day delivery.' });
});

// ───────────────────────────────────────────────────────────── crawlSite

describe('crawlSite', () => {
  it('reads the home page first, then the most informative same-site pages, one at a time', async () => {
    const { ingest, net } = ingestWith(bakerySite());
    const pages = await ingest.crawlSite('shop.test', { maxPages: 5 });
    expect(pages.map((p) => p.url)).toEqual([
      'https://shop.test/',
      'https://shop.test/pricing',
      'https://shop.test/features',
      'https://shop.test/about-us',
      'https://shop.test/faq',
    ]);
    expect(pages[0]).toMatchObject({ title: 'Crusty Bakery' });
    expect(pages[0]!.text).toContain('Sourdough baked at night');
    expect(pages[1]!.text).toContain('$12 per week');
    expect(net.calls).toContain('https://shop.test/broken'); // tried, failed, skipped
    for (const never of ['/login', '/privacy', '/blog/how-we-bake', '/assets/logo.png', 'other.test']) {
      expect(net.calls.some((c) => c.includes(never))).toBe(false);
    }
    expect(net.stats.maxInFlight).toBe(1);
  });

  it('treats www and the bare domain as one site and caps each page at 12,000 characters', async () => {
    const long = Array.from({ length: 3000 }, (_, i) => `<p>Detail number ${i} about our bread.</p>`).join('');
    const { ingest } = ingestWith({
      'https://shop.test/': () => redirected(html(page('Home', '<p>Home</p><a href="https://shop.test/pricing">Pricing</a>')), 'https://www.shop.test/'),
      'https://shop.test/pricing': page('Pricing', long),
    });
    const pages = await ingest.crawlSite('https://shop.test/');
    expect(pages.map((p) => p.url)).toEqual(['https://www.shop.test/', 'https://shop.test/pricing']);
    expect(pages[1]!.text.length).toBeLessThanOrEqual(12_000);
  });

  it('returns [] when the home page cannot be read and propagates aborts', async () => {
    const { ingest } = ingestWith({ 'https://down.test/': () => html('oops', 503) });
    expect(await ingest.crawlSite('https://down.test/')).toEqual([]);
    expect(await ingest.crawlSite('not a url')).toEqual([]);
    const ctrl = new AbortController();
    ctrl.abort();
    const site = ingestWith(bakerySite());
    await expect(site.ingest.crawlSite('https://shop.test/', { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('scores links by keywords and skips pages that never help', () => {
    const score = (url: string, text = '') => linkScore({ url, text }, '/');
    expect(score('https://a.test/pricing')).toBe(11);
    expect(score('https://a.test/x', 'See our plans')).toBe(11);
    expect(score('https://a.test/products/bread')).toBe(8.5);
    expect(score('https://a.test/de/pricing')).toBe(6.5);
    expect(score('https://a.test/pricing?sort=asc')).toBe(9);
    expect(score('https://a.test/blog')).toBe(0.5);
    for (const skipped of ['https://a.test/', 'https://a.test/cart', 'https://a.test/terms', 'https://a.test/blog/post', 'https://a.test/file.zip']) {
      expect(score(skipped)).toBeNull();
    }
  });
});

// ───────────────────────────────────────────────────────────── buildBrief

const MODEL_BRIEF = {
  name: 'Crusty Bakery Loaf Club',
  oneLiner: 'Weekly sourdough delivered before breakfast.',
  description: 'A weekly   sourdough subscription.',
  category: null,
  audience: ['Busy families', 'busy families', 'Remote workers'],
  painPoints: 'No time to buy fresh bread',
  benefits: ['Fresh bread every week'],
  features: [{ name: 'Pick your delivery day' }],
  pricing: '',
  offer: 'Pause any week',
  proof: [],
  objections: [
    { objection: 'Is it more expensive than the supermarket?', answer: '' },
    { objection: 'Can I pause?', answer: 'Yes, any week.' },
  ],
  differentiators: ['Baked at night'],
  tone: 'warm',
  keywords: ['sourdough subscription'],
  constraints: ['Never promise same-day delivery'],
  unknowns: [],
};

describe('buildBrief', () => {
  it('builds the brief from the website, the uploaded files and the campaign with an evidence-only prompt', async () => {
    const withSite = (await base.repos.campaigns.update(campaign.id, { sourceUrl: 'https://shop.test/' }))!;
    const { ingest } = ingestWith(bakerySite());
    await ingest.ingestFile(campaign.id, { name: 'story.txt', mime: 'text/plain', data: Buffer.from('Our grandmother started the bakery.') });
    brain.enqueueJson(MODEL_BRIEF);

    const brief = await ingest.buildBrief({ runId: null }, withSite);

    expect(brain.calls).toHaveLength(1);
    const { meta, req } = brain.calls[0]!;
    expect(meta).toMatchObject({ role: 'agent', campaignId: campaign.id });
    expect(req.system).toMatch(/Never invent prices/);
    expect(req.system).toMatch(/buyer's own language/);
    expect(req.system).toMatch(/unknowns/);
    const prompt = req.parts[0]?.type === 'text' ? req.parts[0].text : '';
    expect(prompt).toContain('Never promise same-day delivery.'); // owner notes
    expect(prompt).toContain('start a weekly loaf subscription'); // goal
    expect(prompt).toContain('Weekly loaf subscription: $12 per week.'); // crawled pricing page
    expect(prompt).toContain('Our grandmother started the bakery.'); // uploaded file
    expect(prompt).toContain('File: story.txt');

    expect(brief.name).toBe('Crusty Bakery Loaf Club');
    expect(brief.description).toBe('A weekly sourdough subscription.');
    expect(brief.category).toBe('');
    expect(brief.audience).toEqual(['Busy families', 'Remote workers']);
    expect(brief.painPoints).toEqual(['No time to buy fresh bread']);
    expect(brief.features).toEqual(['Pick your delivery day']);
    expect(brief.objections).toEqual([{ objection: 'Can I pause?', answer: 'Yes, any week.' }]);
    expect(brief.unknowns.some((u) => u.includes('more expensive than the supermarket'))).toBe(true);
    expect(brief.unknowns.some((u) => /cost/i.test(u))).toBe(true); // pricing was empty
    expect(brief.unknowns.some((u) => /checkout, booking or contact link/.test(u))).toBe(true); // no CTA URL
  });

  it('balances long sources within about 60,000 characters', async () => {
    const huge = (label: string) => Array.from({ length: 4000 }, (_, i) => `${label} sentence ${i} with some words.`).join('\n');
    const withSite = (await base.repos.campaigns.update(campaign.id, { sourceUrl: 'https://big.test/' }))!;
    const { ingest } = ingestWith({ 'https://big.test/': page('Big', `<p>${huge('Website').split('\n').join('</p><p>')}</p>`) });
    await ingest.ingestFile(campaign.id, { name: 'big.txt', mime: 'text/plain', data: Buffer.from(huge('Document')) });
    brain.enqueueJson(MODEL_BRIEF);
    await ingest.buildBrief({}, withSite);
    const prompt = brain.calls[0]!.req.parts[0]?.type === 'text' ? brain.calls[0]!.req.parts[0].text : '';
    expect(prompt.length).toBeLessThan(65_000);
    expect(prompt).toContain('Website sentence 10 ');
    expect(prompt).toContain('Document sentence 10 ');
    const documentChars = prompt.slice(prompt.indexOf('File: big.txt')).length;
    expect(documentChars).toBeGreaterThan(40_000); // the 12k-char web page leaves the rest of the budget to the file
  });

  it('returns a minimal brief without calling the model when there are no sources', async () => {
    const { ingest } = ingestWith({});
    const brief = await ingest.buildBrief({}, campaign);
    expect(brain.calls).toHaveLength(0);
    expect(brief).toMatchObject({ name: 'Crusty Bakery', offer: 'start a weekly loaf subscription', pricing: '', proof: [], audience: [] });
    expect(brief.description).toBe('Never promise same-day delivery.');
    expect(brief.unknowns[0]).toMatch(/website or a document/);
    expect(brief.unknowns.length).toBeGreaterThanOrEqual(5);
  });

  it('says so when the website cannot be read, and propagates model errors', async () => {
    const unreachable = (await base.repos.campaigns.update(campaign.id, { sourceUrl: 'https://down.test/' }))!;
    const { ingest } = ingestWith({ 'https://down.test/': () => html('down', 503) });
    const brief = await ingest.buildBrief({}, unreachable);
    expect(brief.unknowns[0]).toMatch(/could not read the website https:\/\/down\.test\//);
    expect(brain.calls).toHaveLength(0);

    await ingest.ingestFile(campaign.id, { name: 'a.txt', mime: 'text/plain', data: Buffer.from('We sell bread.') });
    brain.failWith = new BudgetExceededError();
    await expect(ingest.buildBrief({}, unreachable)).rejects.toBeInstanceOf(BudgetExceededError);
  });

  it('shares a budget fairly', () => {
    expect(fairShares([10, 100, 1000], 300)).toEqual([10, 100, 190]);
    expect(fairShares([0, 50], 10)).toEqual([0, 10]);
  });
});
