import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Campaign } from '../shared/types';
import type { MarketingService, RequestInfo } from '../server/deps';
import { createMarketingService } from '../server/marketing';
import { createPreviewToken, PREVIEW_TTL_MS, verifyPreviewToken } from '../server/marketing/preview';
import { HttpError, NoProviderError } from '../server/util/errors';
import { notifyOwner } from '../server/util/notify';
import { FakeBrain } from './fakes';
import { createTestBase, type TestBase } from './helpers';

vi.mock('../server/util/notify', () => ({ notifyOwner: vi.fn(async () => undefined) }));

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const CSP = 'sandbox allow-forms allow-scripts allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation';

const doc = (body: string) => `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`;
const LEAD_PAGE = doc(
  `<h1>Free audit</h1>
<form data-lead-form class="lead" method="get" action="https://elsewhere.test/collect" target="_blank">
  <input name="name"><input name="email" type="email"><textarea name="message"></textarea><button>Send</button>
</form>
<div data-thanks style="display:none">Thanks!</div>
<form action="/search"><input name="q"></form>
<script>const tpl = '<form data-lead-form action="x">';</script>`,
);

const info = (over: Partial<RequestInfo> = {}): RequestInfo => ({
  ip: '203.0.113.7',
  userAgent: CHROME,
  referrer: 'https://www.reddit.com/r/smallbusiness/comments/abc?utm=1&email=someone@example.com',
  query: {},
  ...over,
});

async function expectHttpError(promise: Promise<unknown>, status: number, message?: RegExp): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
  if (message) expect((err as HttpError).message).toMatch(message);
}

let t: TestBase;
let brain: FakeBrain;
let svc: MarketingService;
let campaign: Campaign;

beforeEach(async () => {
  t = await createTestBase();
  brain = new FakeBrain();
  svc = createMarketingService({ ...t, brain, publicBaseUrl: () => 'http://localhost:5000/' });
  campaign = await t.repos.campaigns.create({ name: 'Acme Audits', status: 'active' });
  vi.mocked(notifyOwner).mockClear();
});

afterEach(async () => {
  await t.close();
});

const events = async (type: string) => (await t.repos.events.list({ types: [type] })).reverse();
const publish = (slug: string, html = LEAD_PAGE, campaignId = campaign.id) =>
  svc.savePage({ campaignId, slug, title: `Page ${slug}`, html, publish: true });

describe('savePage', () => {
  it('creates a draft, updates it by slug, publishes it and emits page.saved', async () => {
    const draft = await svc.savePage({ campaignId: campaign.id, title: 'Free Audit!', html: LEAD_PAGE });
    expect(draft).toMatchObject({ slug: 'free-audit', status: 'draft', title: 'Free Audit!', url: 'http://localhost:5000/p/free-audit' });
    expect(draft).not.toHaveProperty('html');

    const live = await svc.savePage({ campaignId: campaign.id, slug: 'free-audit', title: 'Free audit v2', html: doc('<p>v2</p>'), publish: true });
    expect(live.id).toBe(draft.id);
    expect(live).toMatchObject({ status: 'published', title: 'Free audit v2' });

    const again = await svc.savePage({ campaignId: campaign.id, slug: '/p/free-audit', title: 'Free audit v3', html: doc('<p>v3</p>') });
    expect(again).toMatchObject({ id: draft.id, status: 'published' });
    expect((await t.repos.pages.get(draft.id))?.html).toContain('v3');
    expect(await t.repos.pages.list({ campaignId: campaign.id })).toHaveLength(1);

    const saved = await events('page.saved');
    expect(saved).toHaveLength(3);
    expect(saved[0]).toMatchObject({ level: 'info', campaignId: campaign.id });
    expect(saved[1]).toMatchObject({ level: 'success' });
    expect(saved[1]!.title).toContain('Free audit v2');
    expect((saved[1]!.data.page as { slug: string }).slug).toBe('free-audit');
    expect(saved[1]!.data.page).not.toHaveProperty('html');
  });

  it('suffixes a slug taken by another campaign and keeps updating the suffixed page', async () => {
    const other = await t.repos.campaigns.create({ name: 'Other' });
    const mine = await svc.savePage({ campaignId: campaign.id, slug: 'offer', title: 'Offer', html: LEAD_PAGE });
    const theirs = await svc.savePage({ campaignId: other.id, slug: 'offer', title: 'Their offer', html: LEAD_PAGE });
    expect(theirs.slug).toBe('offer-2');
    const theirsAgain = await svc.savePage({ campaignId: other.id, slug: 'offer', title: 'Their offer v2', html: LEAD_PAGE });
    expect(theirsAgain).toMatchObject({ id: theirs.id, slug: 'offer-2', title: 'Their offer v2' });
    const mineAgain = await svc.savePage({ campaignId: campaign.id, slug: 'Offer', title: 'Offer v2', html: LEAD_PAGE });
    expect(mineAgain).toMatchObject({ id: mine.id, slug: 'offer' });
    const fromUrl = await svc.savePage({ campaignId: campaign.id, slug: 'https://x.test/p/Spring Sale!?a=1', title: 'Sale', html: LEAD_PAGE });
    expect(fromUrl.slug).toBe('spring-sale');
  });

  it('serialises concurrent saves of the same new slug', async () => {
    const results = await Promise.all(
      [1, 2, 3].map((n) => svc.savePage({ campaignId: campaign.id, slug: 'launch', title: `Launch ${n}`, html: LEAD_PAGE })),
    );
    expect(new Set(results.map((p) => p.id)).size).toBe(1);
    expect(await t.repos.pages.list({ campaignId: campaign.id })).toHaveLength(1);
  });

  it('rejects fragments, oversize documents, empty titles and unknown campaigns', async () => {
    await expectHttpError(svc.savePage({ campaignId: campaign.id, title: 'x', html: '<p>just a fragment</p>' }), 400, /complete HTML document/);
    const huge = doc(`<p>${'x'.repeat(400 * 1024)}</p>`);
    await expectHttpError(svc.savePage({ campaignId: campaign.id, title: 'x', html: huge }), 400, /400 KB/);
    await expectHttpError(svc.savePage({ campaignId: campaign.id, title: '   ', html: LEAD_PAGE }), 400, /title/);
    await expectHttpError(svc.savePage({ campaignId: 'cmp_missing', title: 'x', html: LEAD_PAGE }), 404);
    expect(await t.repos.pages.list()).toHaveLength(0);
  });
});

describe('renderPage', () => {
  it('wires lead forms, injects the helper before </body> and sends the sandbox headers', async () => {
    await publish('audit');
    const out = await svc.renderPage('audit', info({ query: { ch: 'Reddit', l: 'abc1234' } }));
    expect(out).not.toBeNull();
    expect(out!.headers).toMatchObject({
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Cache-Control': 'no-store',
    });
    const html = out!.html;
    expect(html).toContain('<form data-lead-form class="lead" method="post" action="/p/audit/lead">');
    expect(html).not.toContain('elsewhere.test');
    expect(html).not.toContain('target="_blank"');
    expect(html).toMatch(/<input type="text" name="company_website" value="" tabindex="-1" autocomplete="off">/);
    expect(html).toContain('<input type="hidden" name="ch" value="reddit">');
    expect(html).toContain('<input type="hidden" name="l" value="abc1234">');
    expect(html).toContain('<form action="/search">');
    expect(html).toContain(`const tpl = '<form data-lead-form action="x">';`);
    const helperAt = html.indexOf('<script data-rainmaker-helper>');
    expect(helperAt).toBeGreaterThan(html.indexOf('const tpl'));
    expect(helperAt).toBeLessThan(html.lastIndexOf('</body>'));
    expect(html).toContain('"/p/audit/lead"');
    expect(html).not.toContain('data-rainmaker-helper>[data-lead-form]{display:none');
  });

  it('counts a view with an anonymous visitor, the channel and a trimmed referrer', async () => {
    const page = await publish('audit');
    await svc.renderPage('audit', info({ query: { utm_source: 'Newsletter' } }));
    expect((await t.repos.pages.get(page.id))?.views).toBe(1);
    const visits = await t.db.query<Record<string, string>>('SELECT * FROM visits');
    expect(visits).toHaveLength(1);
    expect(visits[0]).toMatchObject({ kind: 'view', ref_id: page.id, campaign_id: campaign.id, channel: 'newsletter' });
    expect(visits[0]!.referrer).toBe('https://www.reddit.com/r/smallbusiness/comments/abc');
    expect(visits[0]!.visitor).toBe(t.box.hmac(`203.0.113.7${CHROME}`, 'visitor'));
    expect(JSON.stringify(visits)).not.toContain('203.0.113.7');
    const metrics = await t.repos.metrics.summary({ campaignId: campaign.id, days: 1 });
    expect(metrics.totals.views).toBe(1);
  });

  it('does not count bots or the thank-you view', async () => {
    const page = await publish('audit');
    const bots = [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
      'curl/8.5.0',
      '',
    ];
    for (const userAgent of bots) expect(await svc.renderPage('audit', info({ userAgent }))).not.toBeNull();
    const thanks = await svc.renderPage('audit', info({ query: { thanks: '1' } }));
    expect(thanks!.html).toContain('<style data-rainmaker-helper>[data-lead-form]{display:none!important}</style>');
    expect((await t.repos.pages.get(page.id))?.views).toBe(0);
    await svc.renderPage('audit', info({ userAgent: SAFARI }));
    expect((await t.repos.pages.get(page.id))?.views).toBe(1);
  });

  it('serves only published pages', async () => {
    await svc.savePage({ campaignId: campaign.id, slug: 'draft', title: 'Draft', html: LEAD_PAGE });
    expect(await svc.renderPage('draft', info())).toBeNull();
    expect(await svc.renderPage('missing', info())).toBeNull();
    expect(await svc.renderPage('../etc/passwd', info())).toBeNull();
    const page = await publish('gone');
    await t.repos.pages.update(page.id, { status: 'archived' });
    expect(await svc.renderPage('gone', info())).toBeNull();
  });
});

describe('owner previews', () => {
  it('renders a draft with a valid token: no view, noindex, forms posting to the preview lead route', async () => {
    await svc.savePage({ campaignId: campaign.id, slug: 'draft', title: 'Draft', html: LEAD_PAGE });
    const page = (await t.repos.pages.getBySlug('draft'))!;
    const { token } = createPreviewToken(t.box, page);
    const out = await svc.renderPage('draft', info({ query: { preview: token, ch: 'reddit' } }), { preview: token });
    expect(out?.preview).toBe(true);
    expect(out!.headers).toMatchObject({ 'Content-Security-Policy': CSP, 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' });
    expect(out!.html).toContain(`action="/p/draft/lead?preview=${token}"`);
    expect(out!.html).toContain(JSON.stringify(`/p/draft/lead?preview=${token}`));
    expect(out!.html).toContain('<input type="hidden" name="ch" value="">');
    expect((await t.repos.pages.get(page.id))!.views).toBe(0);
    expect(await t.db.query('SELECT * FROM visits')).toHaveLength(0);
    const thanks = await svc.renderPage('draft', info({ query: { thanks: '1' } }), { preview: token });
    expect(thanks!.html).toContain('[data-lead-form]{display:none!important}');
  });

  it('ignores tokens that are forged, expired or made for another page', async () => {
    await svc.savePage({ campaignId: campaign.id, slug: 'draft', title: 'Draft', html: LEAD_PAGE });
    const live = await publish('live');
    const draft = (await t.repos.pages.getBySlug('draft'))!;
    const other = createPreviewToken(t.box, live).token;
    const expired = createPreviewToken(t.box, draft, Date.now() - PREVIEW_TTL_MS - 5000).token;
    for (const token of [other, expired, 'x', `${other.split('.')[0]}.${'A'.repeat(43)}`]) {
      expect(await svc.renderPage('draft', info(), { preview: token }), token).toBeNull();
    }
    const counted = await svc.renderPage('live', info(), { preview: createPreviewToken(t.box, draft).token });
    expect(counted?.preview).toBeUndefined();
    expect(counted!.headers['X-Robots-Tag']).toBeUndefined();
    expect((await t.repos.pages.get(live.id))!.views).toBe(1);
  });

  it('checks a preview submission like a real one but stores, counts, emits and sends nothing', async () => {
    const page = await publish('audit');
    const { token } = createPreviewToken(t.box, page);
    const events: string[] = [];
    t.bus.subscribe((e) => events.push(e.type));
    for (let i = 0; i < 8; i++) {
      // Not rate limited either: the owner may try the form as often as they like.
      const lead = await svc.submitLead('audit', { name: 'Owner', email: 'owner@example.com' }, info(), { preview: token });
      expect(lead).toMatchObject({ id: '', campaignId: campaign.id });
    }
    await expectHttpError(svc.submitLead('audit', { name: 'No contact' }, info(), { preview: token }), 400, /email address or phone/);
    expect(await t.repos.leads.list({})).toHaveLength(0);
    expect((await t.repos.pages.get(page.id))!.submissions).toBe(0);
    expect(events).not.toContain('lead.created');
    expect(notifyOwner).not.toHaveBeenCalled();
    // A bad token is an ordinary visitor submission.
    const real = await svc.submitLead('audit', { email: 'visitor@example.com' }, info(), { preview: 'nope' });
    expect(real!.id).not.toBe('');
    expect(notifyOwner).toHaveBeenCalledTimes(1);
  });
});

describe('preview tokens', () => {
  it('are bound to the page id and slug, expire, and cannot be stretched', () => {
    const page = { id: 'pg_abc', slug: 'offer' };
    const now = Date.parse('2026-12-15T12:00:00Z');
    const { token, expiresAt } = createPreviewToken(t.box, page, now);
    expect(expiresAt.getTime() - now).toBeGreaterThanOrEqual(PREVIEW_TTL_MS);
    expect(verifyPreviewToken(t.box, token, page, now)).toBe(true);
    expect(verifyPreviewToken(t.box, token, page, now + PREVIEW_TTL_MS - 1000)).toBe(true);
    expect(verifyPreviewToken(t.box, token, page, now + PREVIEW_TTL_MS + 1000)).toBe(false);
    expect(verifyPreviewToken(t.box, token, { ...page, id: 'pg_other' }, now)).toBe(false);
    expect(verifyPreviewToken(t.box, token, { ...page, slug: 'offer-2' }, now)).toBe(false);
    const [, sig] = token.split('.');
    const later = Math.ceil((now + 2 * PREVIEW_TTL_MS) / 1000).toString(36);
    expect(verifyPreviewToken(t.box, `${later}.${sig}`, page, now + PREVIEW_TTL_MS)).toBe(false);
    for (const bad of [null, undefined, 42, '', token.toUpperCase(), `${token}=`, `x${token}`]) {
      expect(verifyPreviewToken(t.box, bad, page, now)).toBe(false);
    }
  });
});

describe('submitLead', () => {
  it('stores a valid lead with attribution and extra fields, then notifies', async () => {
    const page = await publish('audit');
    const lead = await svc.submitLead(
      'audit',
      {
        name: '  Ada   Lovelace ',
        Email: 'ADA@Example.com',
        message: 'Hello\nI need an audit\u0000',
        company: 'Analytical Engines',
        budget: 5000,
        newsletter: true,
        channel: 'my own field',
        empty: '   ',
        company_website: '',
        ch: 'Reddit',
        l: 'abc1234',
      },
      info(),
    );
    expect(lead).toMatchObject({
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      phone: '',
      message: 'Hello\nI need an audit',
      source: 'reddit',
      status: 'new',
      campaignId: campaign.id,
    });
    expect(lead!.id).toMatch(/^led_/);
    expect(lead!.data).toEqual({
      company: 'Analytical Engines',
      budget: '5000',
      newsletter: 'yes',
      form_channel: 'my own field',
      channel: 'reddit',
      link: 'abc1234',
      page: 'audit',
    });
    expect(await t.repos.leads.get(lead!.id)).toMatchObject({ email: 'ada@example.com', source: 'reddit' });
    expect((await t.repos.pages.get(page.id))?.submissions).toBe(1);

    const created = await events('lead.created');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ level: 'success', campaignId: campaign.id });
    expect(created[0]!.title).toContain('Ada Lovelace');
    expect((created[0]!.data.lead as { id: string }).id).toBe(lead!.id);

    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifyOwner).mock.calls[0]![1]).toMatchObject({ type: 'lead', url: 'http://localhost:5000/results' });
    expect(vi.mocked(notifyOwner).mock.calls[0]![1].title).toContain('Acme Audits');

    const metrics = await t.repos.metrics.summary({ campaignId: campaign.id, days: 1 });
    expect(metrics.totals.leads).toBe(1);
    expect(metrics.byChannel).toContainEqual({ channel: 'reddit', clicks: 0, leads: 1 });
  });

  it('attributes by link code, then by page slug', async () => {
    await publish('audit');
    const link = await svc.createLink({ campaignId: campaign.id, targetUrl: 'http://localhost:5000/p/audit', channel: 'Newsletter' });
    const viaLink = await svc.submitLead('audit', { phone: '+1 (555) 010-2030', l: link.code }, info());
    expect(viaLink).toMatchObject({ source: link.code, phone: '+1 (555) 010-2030' });
    expect(viaLink!.data).toMatchObject({ channel: 'newsletter', link: link.code });
    const direct = await svc.submitLead('audit', { email: 'b@example.org', l: 'not a code!' }, info({ ip: '198.51.100.2' }));
    expect(direct!.source).toBe('audit');
    expect(direct!.data).toEqual({ page: 'audit' });
  });

  it('answers a filled honeypot with an unsaved lead', async () => {
    const page = await publish('audit');
    const lead = await svc.submitLead('audit', { email: 'bot@spam.test', company_website: 'http://spam.test', ch: 'x' }, info());
    expect(lead).toMatchObject({ id: '', campaignId: campaign.id, email: '' });
    expect(await t.repos.leads.list()).toHaveLength(0);
    expect((await t.repos.pages.get(page.id))?.submissions).toBe(0);
    expect(await events('lead.created')).toHaveLength(0);
    expect(notifyOwner).not.toHaveBeenCalled();
  });

  it('rejects invalid submissions with messages for the visitor', async () => {
    await publish('audit');
    const tooManyFields = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`field${i}`, 'x']));
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ name: 'No contact', message: 'hi' }, /email address or phone/],
      [{ email: 'not-an-email' }, /valid email/],
      [{ email: `${'a'.repeat(320)}@x.com` }, /too long/],
      [{ phone: '12' }, /valid phone/],
      [{ phone: '1'.repeat(51) }, /phone number is too long/],
      [{ email: 'a@b.co', name: 'n'.repeat(201) }, /name is too long/],
      [{ email: 'a@b.co', message: 'm'.repeat(5001) }, /message is too long/],
      [{ email: 'a@b.co', ...tooManyFields }, /too many fields/],
      [{ email: 'a@b.co', notes: 'z'.repeat(1001) }, /"notes" is too long/],
    ];
    for (const [fields, message] of cases) await expectHttpError(svc.submitLead('audit', fields, info()), 400, message);
    expect(await t.repos.leads.list()).toHaveLength(0);
    const twenty = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`field${i}`, 'x'.repeat(1000)]));
    expect((await svc.submitLead('audit', { email: 'a@b.co', ...twenty }, info()))!.id).toMatch(/^led_/);
  });

  it('returns null for missing or unpublished pages', async () => {
    await svc.savePage({ campaignId: campaign.id, slug: 'draft', title: 'Draft', html: LEAD_PAGE });
    expect(await svc.submitLead('draft', { email: 'a@b.co' }, info())).toBeNull();
    expect(await svc.submitLead('nope', { email: 'a@b.co' }, info())).toBeNull();
  });

  it('rate limits one visitor to 5 leads a minute', async () => {
    await publish('audit');
    for (let i = 0; i < 5; i++) await svc.submitLead('audit', { email: `v${i}@example.com` }, info());
    await expectHttpError(svc.submitLead('audit', { email: 'v6@example.com' }, info()), 429, /Too many submissions/);
    // Invalid attempts never count, and another device is unaffected.
    await expectHttpError(svc.submitLead('audit', {}, info()), 400);
    const other = await svc.submitLead('audit', { email: 'w@example.com' }, info({ ip: '198.51.100.9' }));
    expect(other!.id).toMatch(/^led_/);
    expect(await t.repos.leads.list()).toHaveLength(6);
  });

  it('caps one address at 100 leads a day even when the user agent rotates', async () => {
    await publish('audit');
    for (let i = 0; i < 100; i++) await svc.submitLead('audit', { email: `r${i}@example.com` }, info({ userAgent: `${CHROME} r${i}` }));
    await expectHttpError(svc.submitLead('audit', { email: 'r100@example.com' }, info({ userAgent: `${CHROME} r100` })), 429);
  });
});

describe('tracked links', () => {
  it('creates a link with a normalised channel and a 7-character unambiguous code', async () => {
    const link = await svc.createLink({ campaignId: campaign.id, targetUrl: '8.8.8.8/pricing', channel: 'Facebook Group', label: '  Post   one ' });
    expect(link.code).toMatch(/^[abcdefghijkmnpqrstuvwxyz23456789]{7}$/);
    expect(link).toMatchObject({
      targetUrl: 'https://8.8.8.8/pricing',
      channel: 'facebook-group',
      label: 'Post one',
      clicks: 0,
      url: `http://localhost:5000/r/${link.code}`,
    });
    const noChannel = await svc.createLink({ campaignId: campaign.id, targetUrl: 'https://8.8.8.8/' });
    expect(noChannel.channel).toBe('other');
  });

  it('resolves with UTM parameters, counting human clicks only', async () => {
    const link = await svc.createLink({ campaignId: campaign.id, targetUrl: 'https://8.8.8.8/pricing?ref=a%2Bb#plans', channel: 'reddit' });
    const target = await svc.resolveLink(link.code, info());
    expect(target).toBe('https://8.8.8.8/pricing?ref=a%2Bb&utm_source=reddit&utm_medium=rainmaker&utm_campaign=acme-audits#plans');
    expect(await svc.resolveLink(link.code.toUpperCase(), info())).toBe(target);
    expect(await svc.resolveLink(link.code, info({ userAgent: 'Twitterbot/1.0' }))).toBe(target);
    expect((await t.repos.links.get(link.id))?.clicks).toBe(2);
    const visits = await t.db.query<Record<string, string>>(`SELECT * FROM visits WHERE kind = 'click'`);
    expect(visits).toHaveLength(2);
    expect(visits[0]).toMatchObject({ ref_id: link.id, channel: 'reddit', campaign_id: campaign.id });
    expect(await svc.resolveLink('zzzzzzz', info())).toBeNull();
    expect(await svc.resolveLink('../../x', info())).toBeNull();
    const metrics = await t.repos.metrics.summary({ campaignId: campaign.id, days: 1 });
    expect(metrics.totals.clicks).toBe(2);
    expect(metrics.topLinks[0]).toMatchObject({ code: link.code, clicks: 2 });
  });

  it('keeps UTM parameters the target already has', async () => {
    const link = await svc.createLink({ campaignId: campaign.id, targetUrl: 'https://8.8.8.8/?utm_source=newsletter&x=1', channel: 'email' });
    expect(await svc.resolveLink(link.code, info())).toBe('https://8.8.8.8/?utm_source=newsletter&x=1&utm_medium=rainmaker&utm_campaign=acme-audits');
  });

  it('adds ch and l when the target is one of our own landing pages', async () => {
    await publish('audit');
    const link = await svc.createLink({ campaignId: campaign.id, targetUrl: 'http://localhost:5000/p/audit', channel: 'LinkedIn' });
    const target = await svc.resolveLink(link.code, info());
    expect(target).toBe(
      `http://localhost:5000/p/audit?utm_source=linkedin&utm_medium=rainmaker&utm_campaign=acme-audits&ch=linkedin&l=${link.code}`,
    );
    // The landing page then carries the attribution into its form.
    const page = await svc.renderPage('audit', info({ query: Object.fromEntries(new URL(target!).searchParams) }));
    expect(page!.html).toContain('<input type="hidden" name="ch" value="linkedin">');
    expect(page!.html).toContain(`<input type="hidden" name="l" value="${link.code}">`);
  });

  it('rejects targets that are not public http(s) addresses', async () => {
    const bad = ['javascript:alert(1)', 'ftp://8.8.8.8/file', 'http://127.0.0.1/admin', 'http://192.168.1.20/', 'http://[::1]/', 'https://user:pw@8.8.8.8/', ''];
    for (const targetUrl of bad) await expectHttpError(svc.createLink({ campaignId: campaign.id, targetUrl, channel: 'x' }), 400);
    await expectHttpError(
      svc.createLink({ campaignId: campaign.id, targetUrl: 'http://localhost:5000/p/not-saved-yet', channel: 'x' }),
      400,
      /no landing page at \/p\/not-saved-yet/,
    );
    await expectHttpError(svc.createLink({ campaignId: 'cmp_missing', targetUrl: 'https://8.8.8.8/', channel: 'x' }), 404);
    expect(await t.repos.links.list()).toHaveLength(0);
  });
});

describe('recordConversion', () => {
  it('stores the conversion, marks the lead won with its value and notifies', async () => {
    await publish('audit');
    const lead = await svc.submitLead('audit', { name: 'Grace', email: 'grace@example.com' }, info());
    await t.repos.leads.update(lead!.id, { value: 500 }); // the agent's estimate before the sale
    vi.mocked(notifyOwner).mockClear();

    const sale = await svc.recordConversion({ campaignId: campaign.id, leadId: lead!.id, amount: 49.999, currency: 'eur', source: 'webhook', note: 'Stripe order 42' });
    expect(sale).toMatchObject({ campaignId: campaign.id, leadId: lead!.id, amount: 50, currency: 'EUR', source: 'webhook', note: 'Stripe order 42' });
    expect(await t.repos.leads.get(lead!.id)).toMatchObject({ status: 'won', value: 50 });

    await svc.recordConversion({ campaignId: campaign.id, leadId: lead!.id, amount: 20, source: 'agent' });
    expect(await t.repos.leads.get(lead!.id)).toMatchObject({ status: 'won', value: 70 });

    const conv = await events('conversion');
    expect(conv).toHaveLength(2);
    expect(conv[0]).toMatchObject({ level: 'success', campaignId: campaign.id });
    expect(conv[0]!.title).toContain('€50.00');
    expect(conv[0]!.title).toContain('Grace');
    expect((conv[0]!.data.conversion as { id: string }).id).toBe(sale.id);
    expect(notifyOwner).toHaveBeenCalledTimes(2);
    expect(vi.mocked(notifyOwner).mock.calls[0]![1]).toMatchObject({ type: 'sale' });

    const metrics = await t.repos.metrics.summary({ campaignId: campaign.id, days: 1 });
    expect(metrics.totals).toMatchObject({ conversions: 2, revenue: 70 });
  });

  it('records a sale without a lead using the defaults', async () => {
    const c = await svc.recordConversion({ campaignId: campaign.id });
    expect(c).toMatchObject({ leadId: null, amount: null, currency: 'USD', source: 'manual', note: '' });
  });

  it('rejects bad amounts, currencies and leads of other campaigns', async () => {
    const other = await t.repos.campaigns.create({ name: 'Other' });
    const foreign = await t.repos.leads.create({ campaignId: other.id, email: 'x@example.com' });
    await expectHttpError(svc.recordConversion({ campaignId: campaign.id, leadId: foreign.id, amount: 10 }), 400, /does not belong/);
    await expectHttpError(svc.recordConversion({ campaignId: campaign.id, leadId: 'led_missing' }), 400);
    await expectHttpError(svc.recordConversion({ campaignId: campaign.id, amount: -1 }), 400);
    await expectHttpError(svc.recordConversion({ campaignId: campaign.id, amount: Number.NaN }), 400);
    await expectHttpError(svc.recordConversion({ campaignId: campaign.id, currency: 'dollars' }), 400);
    await expectHttpError(svc.recordConversion({ campaignId: 'cmp_missing' }), 404);
    expect(await t.repos.conversions.list()).toHaveLength(0);
    expect((await t.repos.leads.get(foreign.id))?.status).toBe('new');
  });
});

describe('generateImage', () => {
  it('stores the image as a public asset and returns its public URL', async () => {
    const file = await svc.generateImage({ runId: null }, { campaignId: campaign.id, prompt: 'A bright hero image of a tidy desk', name: 'Hero Banner.JPG', aspectRatio: '16:9' });
    expect(file).toMatchObject({ kind: 'asset', isPublic: true, mime: 'image/png', name: 'hero-banner.png', campaignId: campaign.id });
    expect(file.url).toBe(`http://localhost:5000/f/${file.id}/hero-banner.png`);
    expect(file.size).toBeGreaterThan(0);
    expect((await t.repos.files.getData(file.id))?.subarray(0, 4).toString('latin1')).toBe('\x89PNG');
    const stored = await t.repos.files.get(file.id);
    expect(stored).toMatchObject({ isPublic: true, kind: 'asset' });

    const unnamed = await svc.generateImage({}, { campaignId: campaign.id, prompt: 'Café owners smiling at a laptop, warm light' });
    expect(unnamed.name).toBe('cafe-owners-smiling-at-a-laptop.png');
  });

  it('refuses data that is not an image and passes provider errors through', async () => {
    brain.image = async () => ({ mime: 'image/png', data: Buffer.from('<svg onload="alert(1)"></svg>'), model: 'x', usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0 } });
    await expect(svc.generateImage({}, { campaignId: campaign.id, prompt: 'logo' })).rejects.toThrow(/not a PNG/);
    brain.image = FakeBrain.prototype.image;
    brain.capabilities.image = false;
    await expect(svc.generateImage({}, { campaignId: campaign.id, prompt: 'logo' })).rejects.toBeInstanceOf(NoProviderError);
    await expectHttpError(svc.generateImage({}, { campaignId: campaign.id, prompt: '  ' }), 400);
    expect(await t.repos.files.list()).toHaveLength(0);
  });

  it('builds encoded public file URLs', () => {
    expect(svc.fileUrl({ id: 'fil_abc', name: 'my hero (1).png' })).toBe('http://localhost:5000/f/fil_abc/my%20hero%20(1).png');
  });
});
