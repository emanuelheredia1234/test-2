import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResearchService } from '../server/deps';
import { createResearchService } from '../server/research';
import { FetchError } from '../server/research/fetch';
import { decodeDuckDuckGoUrl, parseDuckDuckGo } from '../server/research/search';
import { youtubeVideoUrl } from '../server/research/youtube';
import { BudgetExceededError, NoProviderError } from '../server/util/errors';
import { UnsafeUrlError } from '../server/util/net';
import { FakeBrain } from './fakes';
import { createTestBase, type TestBase } from './helpers';

// ───────────────────────────────────────────────────────────── fixtures

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

function html(body: string, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(body, { status: init.status ?? 200, headers: { 'content-type': 'text/html; charset=utf-8', ...init.headers } });
}

/** A Response as returned after redirects (Response.url cannot be set through the constructor). */
function redirected(res: Response, finalUrl: string): Response {
  Object.defineProperty(res, 'url', { value: finalUrl });
  return res;
}

/** In-memory network: exact URL or origin+path → handler / HTML string. Unknown URLs answer 404. */
function fakeNetwork(routes: Record<string, Handler | string>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const u = new URL(url);
    const route = routes[url] ?? routes[`${u.origin}${u.pathname}`];
    if (route === undefined) return html('<h1>Not found</h1>', { status: 404 });
    return typeof route === 'string' ? html(route) : route(u, init);
  };
  return { fetcher, calls };
}

function ddgResultsPage(results: { url: string; title: string; snippet: string }[], withAd = true): string {
  const ad = `<div class="result results_links results_links_deep result--ad"><h2 class="result__title"><a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=ads.test&amp;u3=x">Buy now</a></h2><a class="result__snippet">Sponsored</a></div>`;
  const item = (r: { url: string; title: string; snippet: string }) =>
    `<div class="result results_links results_links_deep web-result"><div class="links_main links_deep result__body">` +
    `<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(r.url)}&amp;rut=abc">${r.title}</a></h2>` +
    `<a class="result__snippet" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(r.url)}">${r.snippet}</a></div></div>`;
  return `<!DOCTYPE html><html><head><title>results at DuckDuckGo</title></head><body><div id="links" class="results">${withAd ? ad : ''}${results.map(item).join('')}</div></body></html>`;
}

/** Minimal valid PDF with one text line per entry of `pages[i]`. */
function buildPdf(pages: string[][], title: string): Buffer {
  const objects: string[] = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((lines, i) => {
    const content = `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map((l) => `(${l.replace(/[\\()]/g, (m) => `\\${m}`)}) Tj T*`).join(' ')} ET`;
    objects[4 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`;
    objects[5 + i * 2] = `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
  });
  const info = 4 + pages.length * 2;
  objects[info] = `<< /Title (${title}) >>`;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = Buffer.byteLength(out, 'latin1');
    out += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// ───────────────────────────────────────────────────────────── setup

let base: TestBase;
let brain: FakeBrain;

function service(routes: Record<string, Handler | string>) {
  const net = fakeNetwork(routes);
  const research = createResearchService({ brain, settings: base.settings, config: base.config, fetcher: net.fetcher });
  return { research, calls: net.calls };
}

beforeAll(async () => {
  base = await createTestBase();
});
afterAll(async () => {
  await base.close();
});
beforeEach(async () => {
  brain = new FakeBrain();
  await base.settings.update({ blockedDomains: [] });
});
afterEach(() => {
  vi.useRealTimers();
});

// ───────────────────────────────────────────────────────────── fetchPage

describe('fetchPage', () => {
  it('reads a page with an honest user agent and reports the final URL', async () => {
    const { research, calls } = service({
      'https://acme.test/start': () =>
        redirected(html('<html><head><title>Acme Bread CRM</title></head><body><h1>Pricing</h1><p>Basic | $29/month</p></body></html>'), 'https://www.acme.test/home'),
    });
    const page = await research.fetchPage('acme.test/start');
    expect(page.url).toBe('https://www.acme.test/home');
    expect(page.title).toBe('Acme Bread CRM');
    expect(page.text).toContain('Basic | $29/month');
    expect(page.truncated).toBe(false);
    expect(new Headers(calls[0]!.init?.headers).get('user-agent')).toBe('RainmakerBot/1.0');
  });

  it('cuts the text at maxChars and flags it', async () => {
    const paragraphs = Array.from({ length: 500 }, (_, i) => `<p>Paragraph ${i} has a few words in it.</p>`).join('');
    const { research } = service({ 'https://long.test/': `<html><body>${paragraphs}</body></html>` });
    const page = await research.fetchPage('https://long.test/', { maxChars: 1000 });
    expect(page.text.length).toBeLessThanOrEqual(1000);
    expect(page.truncated).toBe(true);
  });

  it('reads at most 5 MB of a page', async () => {
    const big = `<html><body>${Array.from({ length: 300_000 }, (_, i) => `<p>bread ${i}</p>`).join('\n')}</body></html>`;
    const { research } = service({ 'https://big.test/': big });
    const page = await research.fetchPage('https://big.test/', { maxChars: 500 });
    expect(page.truncated).toBe(true);
  });

  it('extracts PDF text', async () => {
    const pdf = buildPdf([['Acme price list', 'Basic costs $29 per month']], 'Price list');
    const { research } = service({ 'https://acme.test/prices.pdf': () => new Response(new Uint8Array(pdf), { headers: { 'content-type': 'application/pdf' } }) });
    const page = await research.fetchPage('https://acme.test/prices.pdf');
    expect(page.title).toBe('Price list');
    expect(page.text).toContain('Basic costs $29 per month');
  });

  it('decodes legacy charsets declared by the server', async () => {
    const body = Buffer.concat([Buffer.from('<html><body><p>Caf'), Buffer.from([0xe9]), Buffer.from(' au lait</p></body></html>')]);
    const { research } = service({ 'https://cafe.test/': () => new Response(new Uint8Array(body), { headers: { 'content-type': 'text/html; charset=windows-1252' } }) });
    expect((await research.fetchPage('https://cafe.test/')).text).toBe('Café au lait');
  });

  it('notes pages that need JavaScript', async () => {
    const { research } = service({
      'https://spa.test/': '<html><head><title>App</title><script src="/app.js"></script></head><body><div id="root"></div></body></html>',
    });
    expect((await research.fetchPage('https://spa.test/')).text).toMatch(/without JavaScript/);
  });

  it('gives clear errors for HTTP errors and unsupported content', async () => {
    const { research } = service({
      'https://acme.test/png': () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), { headers: { 'content-type': 'image/png' } }),
      'https://acme.test/private': () => html('no', { status: 403 }),
    });
    await expect(research.fetchPage('https://acme.test/missing')).rejects.toThrow(/HTTP 404/);
    await expect(research.fetchPage('https://acme.test/private')).rejects.toThrow(/HTTP 403.*refused/);
    const err = await research.fetchPage('https://acme.test/png').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FetchError);
    expect((err as Error).message).toMatch(/Cannot read image\/png/);
  });

  it('accepts only http(s) URLs and honours the owner blocked domains without touching the network', async () => {
    const { research, calls } = service({});
    await expect(research.fetchPage('ftp://files.acme.test/a.txt')).rejects.toThrow(/only http and https/);
    await expect(research.fetchPage('javascript:alert(1)')).rejects.toThrow(FetchError);
    await base.settings.update({ blockedDomains: ['competitor.test'] });
    await expect(research.fetchPage('https://www.competitor.test/pricing')).rejects.toThrow(UnsafeUrlError);
    expect(calls).toHaveLength(0);
  });

  it('times out after 20 seconds', async () => {
    await base.settings.get();
    const { research } = service({ 'https://slow.test/': () => new Promise<Response>(() => undefined) });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = research.fetchPage('https://slow.test/');
    const outcome = expect(pending).rejects.toThrow(/Timed out after 20 s/);
    await vi.advanceTimersByTimeAsync(20_001);
    await outcome;
  });

  it('propagates aborts', async () => {
    const ctrl = new AbortController();
    const { research } = service({
      'https://slow.test/': (_u, init) =>
        new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))),
    });
    const pending = research.fetchPage('https://slow.test/', { signal: ctrl.signal });
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});

// ───────────────────────────────────────────────────────────── search

describe('search', () => {
  const RESULTS = Array.from({ length: 10 }, (_, i) => ({ url: `https://site${i}.test/page?id=${i}`, title: `Result <b>${i}</b>`, snippet: `Snippet   ${i}` }));

  it('uses native search when available and maps citations to results', async () => {
    brain.searchAnswer = {
      answer: 'Bakeries sell best locally.',
      citations: [
        ...Array.from({ length: 10 }, (_, i) => ({ url: `https://n${i}.test/`, title: `N${i}` })),
        { url: 'https://n0.test/', title: 'dup' },
      ],
    };
    const { research, calls } = service({});
    const res = await research.search({ campaignId: null }, 'how to sell bread');
    expect(res.answer).toBe('Bakeries sell best locally.');
    expect(res.results).toHaveLength(8);
    expect(res.results[0]).toEqual({ title: 'N0', url: 'https://n0.test/', snippet: '' });
    expect(calls).toHaveLength(0);
  });

  it('falls back to DuckDuckGo without the capability: ads skipped, redirect URLs decoded, max 8', async () => {
    brain.capabilities.search = false;
    const { research, calls } = service({ 'https://html.duckduckgo.com/html/': () => html(ddgResultsPage(RESULTS)) });
    const res = await research.search({}, 'bread  crm');
    expect(calls[0]!.url).toBe('https://html.duckduckgo.com/html/?q=bread%20crm');
    expect(res.answer).toBe('');
    expect(res.results).toHaveLength(8);
    expect(res.results[0]).toEqual({ title: 'Result 0', url: 'https://site0.test/page?id=0', snippet: 'Snippet 0' });
    expect(res.results.some((r) => r.url.includes('duckduckgo.com'))).toBe(false);
  });

  it('falls back when native search fails and filters blocked domains', async () => {
    brain.search = async () => {
      throw new Error('provider down');
    };
    await base.settings.update({ blockedDomains: ['site1.test'] });
    const { research } = service({ 'https://html.duckduckgo.com/html/': () => html(ddgResultsPage(RESULTS.slice(0, 3), false)) });
    const res = await research.search({}, 'bread');
    expect(res.results.map((r) => r.url)).toEqual(['https://site0.test/page?id=0', 'https://site2.test/page?id=2']);
  });

  it('returns an empty list for no results and refuses to get past bot checks', async () => {
    brain.capabilities.search = false;
    const empty = service({ 'https://html.duckduckgo.com/html/': () => html('<html><body><div class="no-results">No results.</div></body></html>') });
    expect(await empty.research.search({}, 'zzzz qqqq')).toEqual({ answer: '', results: [] });
    expect(await empty.research.search({}, '   ')).toEqual({ answer: '', results: [] });
    const challenged = service({
      'https://html.duckduckgo.com/html/': () => html('<html><body><form id="challenge-form" action="//duckduckgo.com/anomaly.js"></form></body></html>', { status: 202 }),
    });
    await expect(challenged.research.search({}, 'bread')).rejects.toThrow(/human verification/);
  });

  it('decodes DuckDuckGo result links', () => {
    expect(decodeDuckDuckGoUrl('//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.test%2Fx%23frag&rut=1')).toBe('https://a.test/x');
    expect(decodeDuckDuckGoUrl('https://duckduckgo.com/y.js?ad_domain=x')).toBeNull();
    expect(decodeDuckDuckGoUrl('https://direct.test/page')).toBe('https://direct.test/page');
    expect(parseDuckDuckGo(ddgResultsPage([]))).toEqual([]);
  });
});

// ───────────────────────────────────────────────────────────── youtube

describe('youtube', () => {
  it('accepts only YouTube video links and canonicalises them', async () => {
    expect(youtubeVideoUrl('https://youtu.be/dQw4w9WgXcQ?t=42')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(youtubeVideoUrl('m.youtube.com/shorts/dQw4w9WgXcQ')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(youtubeVideoUrl('https://www.youtube.com/playlist?list=PL123')).toBeNull();
    expect(youtubeVideoUrl('https://notyoutube.com/watch?v=dQw4w9WgXcQ')).toBeNull();
    const { research } = service({});
    await expect(research.youtube({}, 'https://vimeo.com/123', 'what?')).rejects.toThrow(/youtube\.com and youtu\.be/);
    expect(await research.youtube({}, 'https://youtu.be/dQw4w9WgXcQ', 'Key points?')).toBe('video notes for https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  });

  it('explains that a Google key is needed when no provider can watch video', async () => {
    brain.capabilities.video = false;
    const { research } = service({});
    const err = await research.youtube({}, 'https://youtu.be/dQw4w9WgXcQ', 'Key points?').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoProviderError);
    expect((err as Error).message).toMatch(/Google \(Gemini\).*browser/);
  });
});

// ───────────────────────────────────────────────────────────── deep research

describe('deepResearch', () => {
  it('uses the provider deep research when available', async () => {
    const progress: string[] = [];
    const { research } = service({});
    const res = await research.deepResearch({ campaignId: null }, 'bread pricing', { onProgress: (t) => progress.push(t) });
    expect(res.report).toBe('report on bread pricing');
    expect(progress).toEqual(['researching']);
  });

  function fallbackNetwork(): Record<string, Handler | string> {
    const sources = ['alpha', 'beta', 'gamma', 'delta'].map((name) => ({ url: `https://${name}.test/guide`, title: `${name} guide`, snippet: `${name} snippet` }));
    return {
      'https://html.duckduckgo.com/html/': (u) => {
        const q = u.searchParams.get('q') ?? '';
        // Every query finds alpha; the rest depends on the query.
        const picked = q.includes('one') ? [sources[0]!, sources[1]!] : q.includes('two') ? [sources[0]!, sources[2]!] : [sources[0]!, sources[3]!];
        return html(ddgResultsPage([...picked, { url: 'https://www.youtube.com/watch?v=abcdefghijk', title: 'video', snippet: 'v' }]));
      },
      'https://alpha.test/guide': '<html><body><h1>Alpha</h1><p>Alpha says bakeries should price by weight.</p></body></html>',
      'https://beta.test/guide': '<html><body><h1>Beta</h1><p>Beta says subscriptions raise retention.</p></body></html>',
      'https://gamma.test/guide': () => html('down', { status: 500 }),
      'https://delta.test/guide': '<html><body><h1>Delta</h1><p>Delta measured a 12% lift from bundles.</p></body></html>',
    };
  }

  it('falls back to plan → search → read → synthesise with numbered citations', async () => {
    brain.capabilities.deepResearch = false;
    brain.capabilities.search = false;
    brain.enqueueJson({ queries: ['bread query one', 'bread query two', 'bread query three'] });
    brain.enqueueText('# Bread pricing\n\nPrice by weight [1]. Bundles lift sales [4].\n\n## Sources\n1. junk the model added');
    const progress: string[] = [];
    const { research } = service(fallbackNetwork());
    const res = await research.deepResearch({ campaignId: 'cmp_x' }, 'How should a bakery price bread?', { onProgress: (t) => progress.push(t) });

    expect(brain.calls.map((c) => c.meta.role)).toEqual(['research', 'research']);
    const synthesis = brain.calls[1]!.req.parts[0];
    expect(synthesis?.type === 'text' && synthesis.text).toContain('[1] Alpha');
    const prompt = synthesis?.type === 'text' ? synthesis.text : '';
    expect(prompt).toContain('Alpha says bakeries should price by weight.');
    expect(prompt).toContain('gamma snippet'); // unreadable page → its search snippet, marked as such
    expect(prompt).toContain('(search snippet only)');
    expect(prompt).not.toContain('youtube.com');
    expect(res.citations.map((c) => c.url)).toEqual([
      'https://alpha.test/guide',
      'https://beta.test/guide',
      'https://gamma.test/guide',
      'https://delta.test/guide',
    ]);
    expect(res.report).toMatch(/^# Bread pricing/);
    expect(res.report).not.toContain('junk the model added');
    expect(res.report).toContain('## Sources\n1. [Alpha](https://alpha.test/guide)');
    expect(progress[0]).toMatch(/Planning/);
    expect(progress.filter((p) => p.startsWith('Searching'))).toHaveLength(3);
    expect(progress).toContain('Reading 4 sources');
    expect(progress.at(-1)).toBe('Writing the report');
  });

  it('pads a short plan with the question and reports honestly when nothing is found', async () => {
    brain.capabilities.deepResearch = false;
    brain.capabilities.search = false;
    brain.enqueueJson({ queries: ['only one'] });
    const { research, calls } = service({ 'https://html.duckduckgo.com/html/': () => html(ddgResultsPage([], false)) });
    const res = await research.deepResearch({}, 'an obscure question');
    expect(calls.map((c) => new URL(c.url).searchParams.get('q'))).toEqual(['only one', 'an obscure question']);
    expect(res.citations).toEqual([]);
    expect(res.report).toMatch(/No usable sources were found/);
    expect(brain.calls).toHaveLength(1); // no synthesis call without sources
  });

  it('propagates budget errors and aborts', async () => {
    brain.capabilities.deepResearch = false;
    brain.failWith = new BudgetExceededError();
    const { research } = service(fallbackNetwork());
    await expect(research.deepResearch({}, 'q')).rejects.toBeInstanceOf(BudgetExceededError);

    brain.failWith = null;
    brain.capabilities.deepResearch = true;
    const ctrl = new AbortController();
    ctrl.abort();
    brain.deepResearch = async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    };
    await expect(research.deepResearch({}, 'q', { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});
