import { describe, expect, it } from 'vitest';
import type { UsageRow } from '../../../../shared/api';
import type { AccountEntry, ModelInfo, ProviderStatus } from '../../../../shared/types';
import {
  autoModel,
  decodeChoice,
  effectiveModel,
  encodeChoice,
  isRemoteBrowserUrl,
  modelsForRole,
  niceScale,
  normalizeDomain,
  parseAmount,
  parseLines,
  parseWholeNumber,
  pinsFor,
  providersFor,
  sortAccounts,
  usageByModel,
} from './logic';

/** The order the server reports today (server/llm/providers.ts ROLE_PREFERENCE), per provider. */
const PREFERENCE: Record<ProviderStatus['id'], ProviderStatus['preference']> = {
  anthropic: { agent: 0, fast: 0, research: 1 },
  openai: { agent: 1, fast: 2, research: 2, image: 1 },
  google: { agent: 2, fast: 1, research: 0, image: 0 },
};

function provider(id: ProviderStatus['id'], configured: boolean, defaults: ProviderStatus['defaults'] = {}, preference = PREFERENCE[id]): ProviderStatus {
  return { id, label: id, configured, source: configured ? 'app' : null, keyHint: configured ? 'abcd' : null, lastError: null, defaults, preference };
}

const anthropic = provider('anthropic', true, { agent: 'claude-big', fast: 'claude-small', research: 'claude-big' });
const google = provider('google', true, { agent: 'gemini-pro', fast: 'gemini-flash', research: 'gemini-pro', image: 'gemini-image' });
const openaiOff = provider('openai', false, { agent: 'gpt-x', image: 'gpt-image' });

describe('autoModel', () => {
  it('takes the first configured provider in the role preference', () => {
    expect(autoModel('agent', [anthropic, google, openaiOff])).toEqual({ provider: 'anthropic', model: 'claude-big' });
    expect(autoModel('research', [anthropic, google, openaiOff])).toEqual({ provider: 'google', model: 'gemini-pro' });
    expect(autoModel('image', [anthropic, google, openaiOff])).toEqual({ provider: 'google', model: 'gemini-image' });
  });

  it('skips providers without a key or without a default for the role', () => {
    expect(autoModel('image', [anthropic, openaiOff])).toBeNull();
    expect(autoModel('agent', [openaiOff])).toBeNull();
    expect(autoModel('agent', [])).toBeNull();
  });

  it('follows the order the server reports, not the order of the list', () => {
    const openai = provider('openai', true, { agent: 'gpt-x', image: 'gpt-image' });
    expect(autoModel('agent', [google, openai])).toEqual({ provider: 'openai', model: 'gpt-x' });
    expect(autoModel('image', [openai, google])).toEqual({ provider: 'google', model: 'gemini-image' });
    const googleFirst = provider('google', true, google.defaults, { agent: 0 });
    const anthropicSecond = provider('anthropic', true, anthropic.defaults, { agent: 1 });
    expect(autoModel('agent', [anthropicSecond, googleFirst])).toEqual({ provider: 'google', model: 'gemini-pro' });
    // A provider the server never uses automatically for a role is not offered as "automatic" either.
    expect(autoModel('image', [provider('anthropic', true, { image: 'claude-image' })])).toBeNull();
  });
});

describe('effectiveModel', () => {
  it('uses a pin whose provider has a key', () => {
    const pin = { provider: 'google' as const, model: 'gemini-pro' };
    expect(effectiveModel('agent', pin, [anthropic, google])).toEqual({ choice: pin, pinned: true, ignoredPin: false });
  });

  it('falls back to automatic and flags a pin it cannot use', () => {
    const pin = { provider: 'openai' as const, model: 'gpt-x' };
    expect(effectiveModel('agent', pin, [anthropic, openaiOff])).toEqual({
      choice: { provider: 'anthropic', model: 'claude-big' },
      pinned: false,
      ignoredPin: true,
    });
    expect(effectiveModel('agent', null, [anthropic]).ignoredPin).toBe(false);
  });
});

describe('encodeChoice / decodeChoice', () => {
  it('round-trips, including model ids with colons', () => {
    const choice = { provider: 'openai' as const, model: 'ft:gpt-4o:org:custom' };
    expect(decodeChoice(encodeChoice(choice))).toEqual(choice);
  });

  it('treats empty and unknown values as automatic', () => {
    expect(encodeChoice(null)).toBe('');
    expect(decodeChoice('')).toBeNull();
    expect(decodeChoice('mystery:model')).toBeNull();
    expect(decodeChoice('google:')).toBeNull();
    expect(decodeChoice(':model')).toBeNull();
  });
});

describe('modelsForRole', () => {
  const text: ModelInfo = { id: 't', label: 'T', provider: 'google' };
  const image: ModelInfo = { id: 'i', label: 'I', provider: 'google', image: true };

  it('splits image and text models', () => {
    expect(modelsForRole('image', [text, image])).toEqual([image]);
    expect(modelsForRole('agent', [text, image])).toEqual([text]);
  });

  it('never offers text models for images, but keeps an all-image list for text roles', () => {
    expect(modelsForRole('image', [text])).toEqual([]);
    expect(modelsForRole('fast', [image])).toEqual([image]);
  });
});

describe('number parsing', () => {
  it('accepts phone-keyboard amounts', () => {
    expect(parseAmount(' $8 ', 0, 100)).toBe(8);
    expect(parseAmount('12,5', 0, 100)).toBe(12.5);
    expect(parseAmount('.5', 0, 100)).toBe(0.5);
    expect(parseAmount('1 000', 0, 10000)).toBe(1000);
  });

  it('rejects junk and out-of-range values', () => {
    expect(parseAmount('', 0, 100)).toBeNull();
    expect(parseAmount('abc', 0, 100)).toBeNull();
    expect(parseAmount('-1', 0, 100)).toBeNull();
    expect(parseAmount('101', 0, 100)).toBeNull();
    expect(parseAmount('1e3', 0, 10000)).toBeNull();
  });

  it('whole numbers reject fractions', () => {
    expect(parseWholeNumber('40', 5, 200)).toBe(40);
    expect(parseWholeNumber('40.5', 5, 200)).toBeNull();
    expect(parseWholeNumber('4', 5, 200)).toBeNull();
  });
});

describe('parseLines', () => {
  it('trims, drops blanks and duplicates', () => {
    expect(parseLines(' a \r\n\nb\na\n  ')).toEqual(['a', 'b']);
    expect(parseLines('')).toEqual([]);
  });
});

describe('normalizeDomain', () => {
  it('reduces URLs to a bare host', () => {
    expect(normalizeDomain('https://www.Facebook.com/login')).toBe('facebook.com');
    expect(normalizeDomain('reddit.com')).toBe('reddit.com');
    expect(normalizeDomain('  old.reddit.com/r/x ')).toBe('old.reddit.com');
  });

  it('rejects things that are not domains', () => {
    expect(normalizeDomain('')).toBeNull();
    expect(normalizeDomain('localhost')).toBeNull();
    expect(normalizeDomain('not a domain')).toBeNull();
  });
});

describe('isRemoteBrowserUrl', () => {
  it('accepts CDP schemes only', () => {
    expect(isRemoteBrowserUrl('wss://browser.example.com/devtools?token=x')).toBe(true);
    expect(isRemoteBrowserUrl('http://10.0.0.2:9222')).toBe(true);
    expect(isRemoteBrowserUrl('ftp://example.com')).toBe(false);
    expect(isRemoteBrowserUrl('example.com:9222')).toBe(false);
    expect(isRemoteBrowserUrl('ws://')).toBe(false);
  });
});

function usage(provider: UsageRow['provider'], model: string, role: UsageRow['role'], calls: number, costUsd: number): UsageRow {
  return { provider, model, role, calls, inputTokens: calls * 100, cachedTokens: 0, outputTokens: calls * 10, costUsd };
}

describe('per source', () => {
  const withReplit = (p: ProviderStatus, available: boolean, defaults: ProviderStatus['defaults'], preference: ProviderStatus['preference']): ProviderStatus => ({
    ...p,
    replit: { available, defaults, preference, capabilities: [], lastError: null },
  });

  it('sees the providers through Replit: its availability, defaults and order decide the automatic model', () => {
    const list = [
      withReplit(anthropic, true, { agent: 'claude-opus-5', fast: 'claude-haiku-4-5' }, { agent: 0, fast: 0 }),
      withReplit(google, false, { agent: 'gemini-3.1-pro-preview', image: 'gemini-3-pro-image' }, { agent: 2, image: 0 }),
      withReplit(openaiOff, true, { agent: 'gpt-6-astra', image: 'gpt-image-2' }, { agent: 1, image: 1 }),
    ];
    const replit = providersFor('replit', list);
    expect(replit.map((p) => [p.id, p.configured])).toEqual([
      ['anthropic', true],
      ['google', false],
      ['openai', true],
    ]);
    expect(autoModel('agent', replit)).toEqual({ provider: 'anthropic', model: 'claude-opus-5' });
    expect(autoModel('image', replit)).toEqual({ provider: 'openai', model: 'gpt-image-2' });
    // A Replit pin on a provider Replit does not serve here is ignored, like a pin without a key.
    expect(effectiveModel('agent', { provider: 'google', model: 'gemini-3.1-pro-preview' }, replit)).toMatchObject({ pinned: false, ignoredPin: true });
    expect(providersFor('keys', list)).toEqual(list);
    expect(autoModel('agent', providersFor('keys', list))).toEqual({ provider: 'anthropic', model: 'claude-big' });
  });

  it('keeps the pins of each source apart', () => {
    const settings = { models: { agent: { provider: 'anthropic', model: 'claude-big' } }, replitModels: { agent: { provider: 'anthropic', model: 'claude-opus-5' } } };
    expect(pinsFor('keys', settings as never)).toEqual({ agent: { provider: 'anthropic', model: 'claude-big' } });
    expect(pinsFor('replit', settings as never)).toEqual({ agent: { provider: 'anthropic', model: 'claude-opus-5' } });
  });
});

describe('usageByModel', () => {
  it('keeps usage billed to Replit apart from the same model on an own key', () => {
    const rows = usageByModel([
      { ...usage('anthropic', 'claude-opus-5', 'agent', 10, 1), billing: 'replit' },
      usage('anthropic', 'claude-opus-5', 'agent', 2, 0.5),
      { ...usage('anthropic', 'claude-opus-5', 'research', 1, 0.25), billing: 'replit' },
    ]);
    expect(rows.map((r) => [r.model, r.billing, r.calls, r.costUsd])).toEqual([
      ['claude-opus-5', 'replit', 11, 1.25],
      ['claude-opus-5', 'keys', 2, 0.5],
    ]);
  });

  it('folds the roles of a model into one line, most expensive first', () => {
    const rows = usageByModel([
      usage('anthropic', 'claude-big', 'agent', 10, 1.5),
      usage('google', 'gemini-image', 'image', 2, 2),
      usage('anthropic', 'claude-big', 'research', 3, 2),
      usage('anthropic', 'claude-small', 'fast', 40, 0.1),
      usage('openai', 'gpt-x', '', 0, 0),
    ]);
    expect(rows.map((r) => [r.provider, r.model, r.calls, r.costUsd, r.roles])).toEqual([
      ['anthropic', 'claude-big', 13, 3.5, ['research', 'agent']],
      ['google', 'gemini-image', 2, 2, ['image']],
      ['anthropic', 'claude-small', 40, 0.1, ['fast']],
    ]);
    expect(rows[0]!.tokens).toBe(13 * 110);
  });

  it('keeps the same model of two providers apart and ignores non-finite costs', () => {
    const rows = usageByModel([usage('openai', 'm', 'agent', 1, Number.NaN), usage('google', 'm', 'agent', 2, 0.2)]);
    expect(rows.map((r) => [r.provider, r.costUsd])).toEqual([
      ['google', 0.2],
      ['openai', 0],
    ]);
  });
});

describe('sortAccounts', () => {
  const base = { campaignId: null, username: 'u', hasPassword: true, loginUrl: null, notes: '', createdBy: 'owner', createdAt: '', updatedAt: '' } as const;
  it('puts accounts that need the owner first, then by site', () => {
    const list: AccountEntry[] = [
      { ...base, id: '1', site: 'b.com', label: 'B', status: 'active' },
      { ...base, id: '2', site: 'z.com', label: 'Z', status: 'needs_login' },
      { ...base, id: '3', site: 'a.com', label: 'A', status: 'active' },
    ];
    expect(sortAccounts(list).map((a) => a.id)).toEqual(['2', '3', '1']);
  });
});

describe('niceScale', () => {
  it('rounds up to 1/2/2.5/5 steps', () => {
    expect(niceScale(7.3)).toEqual({ max: 8, step: 2 });
    expect(niceScale(0.37)).toEqual({ max: 0.4, step: 0.1 });
    expect(niceScale(9)).toEqual({ max: 10, step: 2.5 });
    expect(niceScale(100)).toEqual({ max: 100, step: 25 });
  });

  it('copes with zero and junk', () => {
    expect(niceScale(0)).toEqual({ max: 1, step: 0.25 });
    expect(niceScale(Number.NaN)).toEqual({ max: 1, step: 0.25 });
  });
});
