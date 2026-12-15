import { describe, expect, it } from 'vitest';
import type { LandingPage, Lead, TrackedLink } from '../../../../shared/types';
import {
  channelLabel,
  countByStatus,
  formatRate,
  funnel,
  isCurrencyCode,
  leadExtraFields,
  leadName,
  leadOrigin,
  niceTicks,
  pageConversion,
  parseAmount,
  pixelSnippet,
  ratio,
  shortUrl,
  upsertLead,
  utf8Bytes,
  webhookUrl,
} from './resultsLogic';

function lead(over: Partial<Lead> = {}): Lead {
  return {
    id: 'led_1',
    campaignId: 'cmp_1',
    name: 'Maya',
    email: 'maya@example.com',
    phone: '',
    message: '',
    source: '',
    status: 'new',
    value: null,
    notes: '',
    data: {},
    createdAt: '2026-03-01T10:00:00.000Z',
    updatedAt: '2026-03-01T10:00:00.000Z',
    ...over,
  };
}

const page = { slug: 'sprout-planner', title: 'Sprout Planner' } as LandingPage;
const link = { code: 'rd-tomato', label: 'Reddit: tomato answer', channel: 'reddit' } as TrackedLink;

describe('ratio and funnel', () => {
  it('returns null when there is nothing to divide by', () => {
    expect(ratio(3, 0)).toBeNull();
    expect(ratio(3, -1)).toBeNull();
    expect(ratio(Number.NaN, 4)).toBeNull();
    expect(ratio(1, 4)).toBe(0.25);
  });

  it('rates every step against the step before it', () => {
    const steps = funnel({ views: 1000, clicks: 200, leads: 20, conversions: 5, revenue: 0, costUsd: 0 });
    expect(steps.map((s) => s.key)).toEqual(['views', 'clicks', 'leads', 'conversions']);
    expect(steps[0]).toMatchObject({ rate: null, rateOf: null, label: 'Visits' });
    expect(steps[1]).toMatchObject({ rate: 0.2, rateOf: 'of visits' });
    expect(steps[2]).toMatchObject({ rate: 0.1, rateOf: 'of clicks' });
    expect(steps[3]).toMatchObject({ rate: 0.25, rateOf: 'of leads' });
  });

  it('leaves the rate empty when the previous step is empty', () => {
    const steps = funnel({ views: 0, clicks: 0, leads: 0, conversions: 0, revenue: 0, costUsd: 0 });
    expect(steps.every((s) => s.rate === null)).toBe(true);
  });
});

describe('formatRate', () => {
  it('keeps a decimal under 10% so small rates never read as 0%', () => {
    expect(formatRate(0.004)).toMatch(/0\.4\s?%/);
    expect(formatRate(0.23)).toMatch(/23\s?%/);
    expect(formatRate(0)).toMatch(/0\s?%/);
  });
  it('marks tiny and missing rates', () => {
    expect(formatRate(0.00001)).toMatch(/^</);
    expect(formatRate(null)).toBe('—');
    expect(formatRate(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('niceTicks', () => {
  it('starts at zero and covers the maximum with round steps', () => {
    expect(niceTicks(187)).toEqual([0, 50, 100, 150, 200]);
    expect(niceTicks(4)).toEqual([0, 1, 2, 3, 4]);
    const t = niceTicks(0.42);
    expect(t[0]).toBe(0);
    expect(t[t.length - 1]).toBeGreaterThanOrEqual(0.42);
  });
  it('has a sane axis for empty data', () => {
    expect(niceTicks(0)).toEqual([0, 1]);
    expect(niceTicks(Number.NaN)).toEqual([0, 1]);
  });
});

describe('labels', () => {
  it('turns channel slugs into words', () => {
    expect(channelLabel('landing-page')).toBe('Landing page');
    expect(channelLabel('reddit')).toBe('Reddit');
    expect(channelLabel('')).toBe('Direct');
    expect(channelLabel(null)).toBe('Direct');
  });
  it('names a lead by name, then e-mail, then phone', () => {
    expect(leadName({ name: ' ', email: 'a@b.c', phone: '1' })).toBe('a@b.c');
    expect(leadName({ name: '', email: '', phone: '+1 555' })).toBe('+1 555');
    expect(leadName({ name: '', email: '', phone: '' })).toBe('Unnamed lead');
  });
});

describe('leads', () => {
  it('counts leads by status', () => {
    const c = countByStatus([lead(), lead({ id: '2', status: 'won' }), lead({ id: '3', status: 'won' })]);
    expect(c).toEqual({ all: 3, new: 1, contacted: 0, qualified: 0, won: 2, lost: 0 });
  });

  it('resolves the origin against pages and links', () => {
    const o = leadOrigin(lead({ source: 'rd-tomato', data: { page: 'sprout-planner', link: 'rd-tomato', channel: 'reddit' } }), [page], [link]);
    expect(o.label).toBe('Reddit: tomato answer');
    expect(o.parts).toEqual(['Page: Sprout Planner', 'Link: Reddit: tomato answer', 'Channel: Reddit']);
  });

  it('falls back to the raw source when nothing matches', () => {
    expect(leadOrigin(lead({ source: 'email' }), [page], [link])).toEqual({ label: 'email', parts: ['Source: email'] });
    expect(leadOrigin(lead({ source: '' }), [], []).label).toBe('Unknown');
    expect(leadOrigin(lead({ source: 'sprout-planner' }), [page], []).label).toBe('Sprout Planner');
  });

  it('lists the extra form fields as text, without the origin keys', () => {
    const fields = leadExtraFields(lead({ data: { page: 'x', link: 'y', channel: 'z', form_garden_size: 'Two beds', zone: 6, empty: '', nested: { a: 1 } } }));
    expect(fields).toEqual([
      ['garden size', 'Two beds'],
      ['zone', '6'],
      ['nested', '{"a":1}'],
    ]);
  });

  it('keeps the inbox newest first and replaces existing leads', () => {
    const a = lead({ id: 'a', createdAt: '2026-03-01T10:00:00.000Z' });
    const b = lead({ id: 'b', createdAt: '2026-03-02T10:00:00.000Z' });
    expect(upsertLead([a], b).map((l) => l.id)).toEqual(['b', 'a']);
    const updated = upsertLead([b, a], { ...a, status: 'won' });
    expect(updated.map((l) => l.id)).toEqual(['b', 'a']);
    expect(updated[1]?.status).toBe('won');
  });
});

describe('parseAmount', () => {
  it('accepts plain, dollar and thousands-separated amounts', () => {
    expect(parseAmount('19')).toEqual({ value: 19, error: null });
    expect(parseAmount(' $49.90 ')).toEqual({ value: 49.9, error: null });
    expect(parseAmount('1,299.50')).toEqual({ value: 1299.5, error: null });
  });
  it('treats empty as no amount and rejects anything else', () => {
    expect(parseAmount('')).toEqual({ value: null, error: null });
    expect(parseAmount('abc').error).toMatch(/amount/);
    expect(parseAmount('-5').error).not.toBeNull();
    expect(parseAmount('1.999').error).not.toBeNull();
    expect(parseAmount('99999999999').error).toMatch(/too large/);
  });
  it('checks currency codes', () => {
    expect(isCurrencyCode('usd')).toBe(true);
    expect(isCurrencyCode('EURO')).toBe(false);
    expect(isCurrencyCode('U$')).toBe(false);
  });
});

describe('sales hooks', () => {
  const campaign = { id: 'cmp_1', webhookKey: 'secret key' };
  it('masks the webhook key until revealed', () => {
    expect(webhookUrl('https://x.example/', campaign, false)).toBe('https://x.example/hook/conversion/cmp_1?key=••••••••');
    expect(webhookUrl('https://x.example', campaign, false)).not.toContain('secret');
    expect(webhookUrl('https://x.example', campaign)).toBe('https://x.example/hook/conversion/cmp_1?key=secret%20key');
  });
  it('builds the thank-you pixel', () => {
    expect(pixelSnippet('https://x.example/', campaign)).toBe('<img src="https://x.example/t/c.gif?c=cmp_1" width="1" height="1" alt="">');
    expect(pixelSnippet('https://x.example', campaign, 19)).toContain('c=cmp_1&v=19');
  });
});

describe('pages', () => {
  it('measures HTML in UTF-8 bytes', () => {
    expect(utf8Bytes('abc')).toBe(3);
    expect(utf8Bytes('é')).toBe(2);
  });
  it('computes page conversion', () => {
    expect(pageConversion({ views: 100, submissions: 3 })).toBe(0.03);
    expect(pageConversion({ views: 0, submissions: 0 })).toBeNull();
  });
  it('shortens URLs for display', () => {
    expect(shortUrl('https://www.example.com/p/sprout?x=1')).toBe('example.com/p/sprout?x=1');
    expect(shortUrl('https://example.com/')).toBe('example.com');
    expect(shortUrl('not a url')).toBe('not a url');
  });
});
