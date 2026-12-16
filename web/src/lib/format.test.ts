import { describe, expect, it } from 'vitest';
import { upsertMessage, type ChatItem } from '../components/chat/useChat';
import {
  computeDelta,
  formatBytes,
  formatCount,
  formatDayLabel,
  formatRelative,
  formatUsd,
  hostOf,
  plural,
  truncate,
} from './format';
import { markdownToText } from './markdown';
import { pendingSetupStep } from './setup';
import type { AiStatus } from '../../../shared/types';
import { appState, campaign, provider } from './testFixtures';
import { isEmail, normalizeWebUrl } from './url';

describe('number formatting', () => {
  it('never shows a tiny cost as $0.00', () => {
    expect(formatUsd(0.004)).toMatch(/^<.*0\.01$/);
    expect(formatUsd(0)).toMatch(/0\.00/);
    expect(formatUsd(Number.NaN)).toMatch(/0\.00/);
  });

  it('switches to compact counts at ten thousand', () => {
    expect(formatCount(1284)).toMatch(/^1.?284$/);
    expect(formatCount(12_900)).toMatch(/12\.9\s?K/i);
  });

  it('pluralises', () => {
    expect(plural(1, 'lead')).toBe('1 lead');
    expect(plural(3, 'reply', 'replies')).toBe('3 replies');
  });

  it('formats sizes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(3.5 * 1024 * 1024)).toBe('3.5 MB');
  });
});

describe('computeDelta', () => {
  it('labels rises, falls, no change and new', () => {
    expect(computeDelta(120, 100)).toMatchObject({ direction: 'up', label: '+20%' });
    expect(computeDelta(80, 100)).toMatchObject({ direction: 'down', label: '−20%' });
    expect(computeDelta(100, 100)).toMatchObject({ direction: 'flat', label: '0%' });
    expect(computeDelta(5, 0)).toMatchObject({ direction: 'new', ratio: null });
    expect(computeDelta(0, 0)).toMatchObject({ direction: 'flat' });
  });
});

describe('time formatting', () => {
  const now = Date.parse('2026-03-10T12:00:00Z');

  it('says "just now" for the last few seconds and is empty for bad input', () => {
    expect(formatRelative('2026-03-10T11:59:50Z', now)).toBe('just now');
    expect(formatRelative('nonsense', now)).toBe('');
    expect(formatRelative(null, now)).toBe('');
  });

  it('uses the largest fitting unit', () => {
    expect(formatRelative('2026-03-10T11:55:00Z', now)).toMatch(/5/);
    expect(formatRelative('2026-03-10T09:00:00Z', now)).toMatch(/3/);
  });

  it('labels today and yesterday by local calendar day', () => {
    const local = new Date(2026, 2, 10, 15, 0);
    expect(formatDayLabel(new Date(2026, 2, 10, 0, 5).toISOString(), local)).toBe('Today');
    expect(formatDayLabel(new Date(2026, 2, 9, 23, 55).toISOString(), local)).toBe('Yesterday');
    expect(formatDayLabel(new Date(2026, 2, 2, 9, 0).toISOString(), local)).not.toMatch(/Today|Yesterday/);
  });
});

describe('text helpers', () => {
  it('extracts hosts', () => {
    expect(hostOf('https://www.example.com/a?b')).toBe('example.com');
    expect(hostOf('not a url')).toBe('not a url');
    expect(hostOf(null)).toBe('');
  });

  it('truncates with an ellipsis', () => {
    expect(truncate('hello world', 6)).toBe('hello…');
    expect(truncate('short', 10)).toBe('short');
  });

  it('makes one-line previews of markdown, tables included', () => {
    const md = '## Plan\n\n| Channel | Leads |\n|---|---:|\n| Reddit | 4 |\n\nSee [the page](https://example.com).';
    expect(markdownToText(md)).toBe('Plan Channel Leads Reddit 4 See the page.');
    expect(markdownToText('a'.repeat(400), 10)).toHaveLength(10);
  });
});

describe('url input', () => {
  it('adds https and rejects things that are not web addresses', () => {
    expect(normalizeWebUrl(' example.com/pricing ')).toBe('https://example.com/pricing');
    expect(normalizeWebUrl('http://localhost:3000')).toBe('http://localhost:3000/');
    expect(normalizeWebUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeWebUrl('just words')).toBeNull();
    expect(normalizeWebUrl('')).toBeNull();
  });

  it('checks e-mail shape', () => {
    expect(isEmail('owner@example.com')).toBe(true);
    expect(isEmail('owner@example')).toBe(false);
  });
});

describe('pendingSetupStep', () => {
  const auth = { configured: true, authenticated: true, setupCodeRequired: false, appName: 'Rainmaker' };

  it('walks password → keys → product → business → done', () => {
    expect(pendingSetupStep({ ...auth, configured: false }, null)).toBe('password');
    expect(pendingSetupStep(auth, null)).toBeNull();
    expect(pendingSetupStep(auth, appState({ providers: [provider(false)] }))).toBe('keys');
    expect(pendingSetupStep(auth, appState({ campaigns: [] }))).toBe('product');
    expect(pendingSetupStep(auth, appState({ campaigns: [campaign('draft')] }))).toBe('business');
    expect(pendingSetupStep(auth, appState({ campaigns: [campaign('draft')] }), true)).toBeNull();
    expect(pendingSetupStep(auth, appState())).toBeNull();
  });

  it('counts Replit AI as set up only once it is chosen and available', () => {
    const ai = (over: Partial<AiStatus>): AiStatus => ({
      chosen: null,
      active: 'replit',
      replit: { available: true, providers: ['anthropic'], onReplit: true },
      keys: { providers: [] },
      borrowed: {},
      unavailable: [],
      notes: [],
      ...over,
    });
    const noKey = { providers: [provider(false)] };
    // Available but not chosen yet (automatic): the AI step still asks.
    expect(pendingSetupStep(auth, appState({ ...noKey, ai: ai({}) }))).toBe('keys');
    expect(pendingSetupStep(auth, appState({ ...noKey, ai: ai({ chosen: 'replit' }) }))).toBeNull();
    expect(pendingSetupStep(auth, appState({ ...noKey, ai: ai({ chosen: 'replit', replit: { available: false, providers: [], onReplit: true } }) }))).toBe('keys');
    expect(pendingSetupStep(auth, appState({ ...noKey, ai: ai({ chosen: 'keys', active: 'keys' }) }))).toBe('keys');
  });
});

describe('upsertMessage', () => {
  const msg = (id: string, at: string, over: Partial<ChatItem> = {}): ChatItem => ({
    id,
    campaignId: null,
    role: 'agent',
    content: id,
    createdAt: at,
    ...over,
  });

  it('keeps chronological order and unique ids', () => {
    let list = upsertMessage([], msg('b', '2026-01-01T10:02:00Z'));
    list = upsertMessage(list, msg('a', '2026-01-01T10:01:00Z'));
    list = upsertMessage(list, msg('b', '2026-01-01T10:02:00Z', { content: 'edited' }));
    expect(list.map((m) => `${m.id}:${m.content}`)).toEqual(['a:a', 'b:edited']);
  });

  it('keeps unsent messages at the end and swaps an optimistic copy for the saved one', () => {
    const pending = msg('local-1', '2026-01-01T10:00:00Z', { role: 'owner', content: 'hi', pending: 'sending' });
    let list = upsertMessage([], pending);
    list = upsertMessage(list, msg('x', '2026-01-01T10:05:00Z'));
    expect(list.map((m) => m.id)).toEqual(['x', 'local-1']);
    // The live `message` event can arrive before the POST answers.
    list = upsertMessage(list, msg('srv-1', '2026-01-01T10:06:00Z', { role: 'owner', content: 'hi' }));
    expect(list.map((m) => m.id)).toEqual(['x', 'srv-1']);
  });
});
