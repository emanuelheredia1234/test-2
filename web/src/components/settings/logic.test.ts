import { describe, expect, it } from 'vitest';
import type { AccountEntry, ModelInfo, ProviderStatus, Run } from '../../../../shared/types';
import {
  autoModel,
  costByModel,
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
  sortAccounts,
} from './logic';

function provider(id: ProviderStatus['id'], configured: boolean, defaults: ProviderStatus['defaults'] = {}): ProviderStatus {
  return { id, label: id, configured, source: configured ? 'app' : null, keyHint: configured ? 'abcd' : null, lastError: null, defaults };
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

function run(provider: Run['provider'], model: string | null, costUsd: number): Run {
  return {
    id: Math.random().toString(36),
    campaignId: null,
    taskId: null,
    kind: 'task',
    status: 'completed',
    title: 't',
    provider,
    model,
    steps: 1,
    inputTokens: 0,
    outputTokens: 0,
    costUsd,
    summary: null,
    error: null,
    startedAt: '2026-01-01T00:00:00Z',
    endedAt: null,
  } as Run;
}

describe('costByModel', () => {
  it('sums per model, most expensive first', () => {
    const rows = costByModel([run('anthropic', 'a', 0.5), run('google', 'g', 2), run('anthropic', 'a', 1), run(null, null, 0)]);
    expect(rows.map((r) => [r.model, r.costUsd, r.runs])).toEqual([
      ['g', 2, 1],
      ['a', 1.5, 2],
      [null, 0, 1],
    ]);
  });

  it('ignores non-finite costs', () => {
    expect(costByModel([run('google', 'g', Number.NaN)])[0].costUsd).toBe(0);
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
