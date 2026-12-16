import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ModelInfo, ModelRole, ProviderId } from '../shared/types';
import { createBrain } from '../server/llm/brain';
import { estimateCost, estimateImageCost } from '../server/llm/pricing';
import { PROVIDER_DEFAULTS, PROVIDER_LABELS, PROVIDER_PRICING } from '../server/llm/providers';
import {
  LlmError,
  ZERO_USAGE,
  type Brain,
  type DeepResearchRequest,
  type DeepResearchResult,
  type ImageRequest,
  type ImageResult,
  type LlmErrorKind,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type ProviderFactory,
  type VideoRequest,
} from '../server/llm/types';
import { BudgetExceededError, NoProviderError } from '../server/util/errors';
import type { Logger } from '../server/util/log';
import { createTestBase, type TestBase } from './helpers';

// Backoff waits are recorded instead of slept so retry tests run instantly.
const sleeps = vi.hoisted(() => ({ delays: [] as number[] }));
vi.mock('../server/util/misc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/util/misc')>();
  return {
    ...actual,
    sleep: async (ms: number, signal?: AbortSignal) => {
      sleeps.delays.push(ms);
      if (signal?.aborted) {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      }
    },
  };
});

type Step = Partial<LlmResponse> | Error | ((req: LlmRequest) => Partial<LlmResponse> | Error);

function reply(model: string, p: Partial<LlmResponse> = {}): LlmResponse {
  return { text: 'ok', toolCalls: [], stop: 'end', model, usage: { ...ZERO_USAGE, inputTokens: 100, outputTokens: 10 }, citations: [], ...p };
}

const fail = (p: ProviderId, kind: LlmErrorKind, message: string = kind, status?: number) => new LlmError(p, kind, message, status);

/** Scriptable vendor: `script` answers call() in order (default "ok"); every factory build records its key. */
class FakeVendor {
  calls: LlmRequest[] = [];
  script: Step[] = [];
  keys: string[] = [];
  validateError: Error | null = null;
  factoryError: Error | null = null;
  listModels = vi.fn(async (): Promise<ModelInfo[]> => [{ id: `${this.id}-model`, label: 'Model', provider: this.id }]);
  image = vi.fn(async (req: ImageRequest): Promise<ImageResult> => ({ mime: 'image/png', data: Buffer.from('png'), model: `${req.model}-served`, usage: { ...ZERO_USAGE } }));
  video = vi.fn(async (req: VideoRequest): Promise<LlmResponse> => reply(req.model, { text: `about ${req.url}` }));
  research = vi.fn(
    async (req: DeepResearchRequest & { model: string }): Promise<DeepResearchResult> => ({ report: `report: ${req.question}`, citations: [], usage: { ...ZERO_USAGE }, model: 'deep-model' }),
  );

  constructor(
    readonly id: ProviderId,
    readonly defaults: Partial<Record<ModelRole, string>>,
    readonly caps: { image?: boolean; video?: boolean; deepResearch?: boolean } = {},
  ) {}

  factory: ProviderFactory = (key) => {
    this.keys.push(key);
    if (this.factoryError) throw this.factoryError;
    const provider: LlmProvider = {
      id: this.id,
      call: async (req) => {
        this.calls.push(req);
        const step = this.script.shift() ?? {};
        const out = typeof step === 'function' ? step(req) : step;
        if (out instanceof Error) throw out;
        return reply(req.model, out);
      },
      listModels: () => this.listModels(),
      validate: async () => {
        if (this.validateError) throw this.validateError;
      },
      defaults: () => ({ ...this.defaults }),
    };
    if (this.caps.image) provider.generateImage = (req) => this.image(req);
    if (this.caps.video) provider.analyzeVideo = (req) => this.video(req);
    if (this.caps.deepResearch) provider.deepResearch = (req) => this.research(req);
    return provider;
  };
}

const KEY = { anthropic: 'sk-ant-test-key-0001', openai: 'sk-openai-test-key-0002', google: 'AIza-google-test-key-0003' } as const;

interface Harness {
  t: TestBase;
  brain: Brain;
  vendors: Record<ProviderId, FakeVendor>;
  logs: string[];
}
let current: Harness | null = null;

async function setup(
  keys: { env?: Partial<Record<ProviderId, string>>; app?: Partial<Record<ProviderId, string>> } = {},
  tweak?: (v: Record<ProviderId, FakeVendor>) => void,
): Promise<Harness> {
  const t = await createTestBase({ envKeys: { anthropic: null, openai: null, google: null, ...keys.env } });
  for (const [id, key] of Object.entries(keys.app ?? {})) await t.repos.secrets.set(`key:${id}`, key);
  const vendors: Record<ProviderId, FakeVendor> = {
    anthropic: new FakeVendor('anthropic', { agent: 'a-agent', fast: 'a-fast', research: 'a-research' }),
    openai: new FakeVendor('openai', { agent: 'o-agent', fast: 'o-fast', research: 'o-research', image: 'o-image' }, { image: true }),
    google: new FakeVendor('google', { agent: 'g-agent', fast: 'g-fast', research: 'g-research', image: 'g-image' }, { image: true, video: true, deepResearch: true }),
  };
  tweak?.(vendors);
  const logs: string[] = [];
  const write = (msg: string, extra?: unknown) => logs.push(`${msg} ${extra === undefined ? '' : String(extra)}`);
  const log: Logger = { debug: write, info: write, warn: write, error: write, child: () => log };
  const factories = { anthropic: vendors.anthropic.factory, openai: vendors.openai.factory, google: vendors.google.factory };
  current = { t, brain: createBrain({ repos: t.repos, settings: t.settings, config: t.config, factories, log }), vendors, logs };
  return current;
}

async function usageRows(t: TestBase) {
  return t.db.query<{ provider: string; model: string; role: string; run_id: string | null; campaign_id: string | null; input_tokens: number; cached_tokens: number; output_tokens: number; cost_usd: number }>(
    'SELECT provider, model, role, run_id, campaign_id, input_tokens, cached_tokens, output_tokens, cost_usd FROM usage ORDER BY id',
  );
}

/** Each wait is the nominal backoff ±20 % jitter. */
function expectBackoff(nominal: number[]): void {
  expect(sleeps.delays).toHaveLength(nominal.length);
  sleeps.delays.forEach((d, i) => {
    expect(d).toBeGreaterThanOrEqual(nominal[i] * 0.8);
    expect(d).toBeLessThanOrEqual(nominal[i] * 1.2);
  });
}

const ask = { system: 'sys', parts: [{ type: 'text' as const, text: 'hello' }] };

afterEach(async () => {
  await current?.t.close();
  current = null;
  sleeps.delays.length = 0;
  vi.restoreAllMocks();
});

describe('brain: resolution', () => {
  it('has nothing to offer without keys', async () => {
    const { brain } = await setup();
    expect(await brain.providers()).toEqual([]);
    expect(await brain.resolve('agent')).toBeNull();
    expect(await brain.can('search')).toBe(false);
    await expect(brain.call({ role: 'agent' }, ask)).rejects.toBeInstanceOf(NoProviderError);
  });

  it('follows ROLE_PREFERENCE among configured providers; image only resolves to image-capable providers', async () => {
    const { brain } = await setup({ env: { openai: KEY.openai }, app: { google: KEY.google } });
    expect(await brain.providers()).toEqual(['openai', 'google']);
    expect(await brain.resolve('agent')).toEqual({ provider: 'openai', model: 'o-agent' });
    expect(await brain.resolve('fast')).toEqual({ provider: 'google', model: 'g-fast' });
    expect(await brain.resolve('research')).toEqual({ provider: 'google', model: 'g-research' });
    expect(await brain.resolve('image')).toEqual({ provider: 'google', model: 'g-image' });

    const noGoogleImages = await setup({ app: { google: KEY.google, openai: KEY.openai } }, (v) => (v.google.caps.image = false));
    expect(await noGoogleImages.brain.resolve('image')).toEqual({ provider: 'openai', model: 'o-image' });

    const claudeOnly = await setup({ app: { anthropic: KEY.anthropic } });
    expect(await claudeOnly.brain.resolve('image')).toBeNull();
    expect(await claudeOnly.brain.resolve('research')).toEqual({ provider: 'anthropic', model: 'a-research' });
  });

  it('uses pinned models when their provider is configured', async () => {
    const { brain, t, vendors } = await setup({ app: { google: KEY.google, anthropic: KEY.anthropic } });
    await t.settings.update({
      models: {
        agent: { provider: 'google', model: 'g-pinned' },
        fast: { provider: 'openai', model: 'o-pinned' }, // openai has no key: ignored
        image: { provider: 'anthropic', model: 'a-image' }, // anthropic cannot generate images: ignored
      },
    });
    expect(await brain.resolve('agent')).toEqual({ provider: 'google', model: 'g-pinned' });
    expect(await brain.resolve('fast')).toEqual({ provider: 'anthropic', model: 'a-fast' });
    expect(await brain.resolve('image')).toEqual({ provider: 'google', model: 'g-image' });
    const res = await brain.call({ role: 'agent' }, ask);
    expect(res.provider).toBe('google');
    expect(vendors.google.calls[0].model).toBe('g-pinned');
  });

  it('skips a provider whose adapter cannot be built and shows why', async () => {
    const { brain, vendors } = await setup({ app: { anthropic: KEY.anthropic, openai: KEY.openai } }, (v) => {
      v.anthropic.factoryError = fail('anthropic', 'unknown', 'adapter unavailable');
    });
    expect(await brain.resolve('agent')).toEqual({ provider: 'openai', model: 'o-agent' });
    expect((await brain.call({ role: 'agent' }, ask)).provider).toBe('openai');
    expect(vendors.anthropic.keys).toHaveLength(1); // the failed build is remembered, not retried per call
    expect((await brain.status()).find((s) => s.id === 'anthropic')?.lastError).toBe('adapter unavailable');
  });
});

describe('brain: keys', () => {
  it('prefers the stored key over the env key and reports source and hint', async () => {
    const { brain, t, vendors } = await setup({ env: { anthropic: KEY.anthropic } });
    const before = (await brain.status()).find((s) => s.id === 'anthropic');
    expect(before).toEqual({
      id: 'anthropic',
      label: PROVIDER_LABELS.anthropic,
      configured: true,
      source: 'env',
      keyHint: '0001',
      lastError: null,
      defaults: PROVIDER_DEFAULTS.anthropic,
      // Its place in the automatic choice per role (ROLE_PREFERENCE): first for the agent and fast jobs, no images.
      preference: { agent: 0, fast: 0, research: 1 },
      // Through Replit AI Integrations: not present in this environment; its defaults and place there are reported.
      replit: {
        available: false,
        defaults: { agent: 'claude-opus-5', research: 'claude-opus-5', fast: 'claude-haiku-4-5' },
        preference: { agent: 0, fast: 0, research: 0 },
        capabilities: ['search'],
        lastError: null,
      },
      activeSource: 'keys',
    });
    await brain.call({ role: 'agent' }, ask);
    expect(vendors.anthropic.keys).toEqual([KEY.anthropic]);

    const saved = await brain.setKey('anthropic', '  sk-ant-app-key-9999 \n');
    expect(saved).toMatchObject({ configured: true, source: 'app', keyHint: '9999' });
    expect(await t.repos.secrets.get('key:anthropic')).toBe('sk-ant-app-key-9999');
    await brain.call({ role: 'agent' }, ask);
    expect(vendors.anthropic.keys).toEqual([KEY.anthropic, 'sk-ant-app-key-9999']); // validated instance reused

    expect(await brain.removeKey('anthropic')).toMatchObject({ configured: true, source: 'env', keyHint: '0001' });
    expect(await t.repos.secrets.get('key:anthropic')).toBeNull();
    await brain.call({ role: 'agent' }, ask);
    expect(vendors.anthropic.keys.at(-1)).toBe(KEY.anthropic);
  });

  it('stores nothing when the key fails validation', async () => {
    const { brain, t, vendors } = await setup();
    vendors.openai.validateError = fail('openai', 'auth', 'Incorrect API key provided', 401);
    await expect(brain.setKey('openai', 'sk-bad-key-123456')).rejects.toMatchObject({ name: 'LlmError', kind: 'auth' });
    await expect(brain.setKey('openai', '   ')).rejects.toMatchObject({ kind: 'auth' });
    expect(await t.repos.secrets.get('key:openai')).toBeNull();
    expect(await brain.providers()).toEqual([]);
    expect((await brain.status()).find((s) => s.id === 'openai')).toMatchObject({ configured: false, source: null, keyHint: null });
  });

  it('caches provider instances per key until invalidate() or a settings change', async () => {
    const { brain, t, vendors } = await setup({ app: { google: KEY.google } });
    await brain.call({ role: 'fast' }, ask);
    await brain.call({ role: 'agent' }, ask);
    expect(vendors.google.keys).toHaveLength(1);
    brain.invalidate();
    await brain.call({ role: 'fast' }, ask);
    expect(vendors.google.keys).toHaveLength(2);
    await t.settings.update({ idleSeconds: 30 });
    await brain.call({ role: 'fast' }, ask);
    expect(vendors.google.keys).toHaveLength(3);
  });

  it('caches model lists for 10 minutes and falls back to the cached list when a refresh fails', async () => {
    const { brain, vendors } = await setup({ app: { google: KEY.google } });
    let now = Date.parse('2026-12-15T10:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    expect(await brain.models('google')).toEqual([{ id: 'google-model', label: 'Model', provider: 'google' }]);
    await brain.models('google');
    expect(vendors.google.listModels).toHaveBeenCalledTimes(1);
    now += 11 * 60_000;
    await brain.models('google');
    expect(vendors.google.listModels).toHaveBeenCalledTimes(2);
    now += 11 * 60_000;
    vendors.google.listModels.mockRejectedValueOnce(fail('google', 'overloaded', 'Gemini API 503'));
    expect(await brain.models('google')).toHaveLength(1);
    expect((await brain.status()).find((s) => s.id === 'google')?.lastError).toBe('Gemini API 503');
    expect(await brain.models('openai')).toEqual([]);
  });
});

describe('brain: calls', () => {
  it('retries transient errors with jittered backoff, then succeeds', async () => {
    const { brain, t, vendors } = await setup({ app: { google: KEY.google, openai: KEY.openai } });
    vendors.google.script = [fail('google', 'rate_limit', 'slow down', 429), fail('google', 'overloaded', 'busy', 503), { text: 'hi' }];
    const res = await brain.call({ role: 'fast' }, ask);
    expect(res).toMatchObject({ text: 'hi', provider: 'google' });
    expect(vendors.google.calls).toHaveLength(3);
    expect(vendors.openai.calls).toHaveLength(0);
    expectBackoff([1_000, 4_000]);
    expect(await usageRows(t)).toHaveLength(1);
    expect((await brain.status()).find((s) => s.id === 'google')?.lastError).toBeNull();
  });

  it("waits at least as long as the provider's Retry-After, and skips a provider that asks for too long", async () => {
    const { brain, vendors } = await setup({ app: { google: KEY.google, anthropic: KEY.anthropic } });
    const limited = (ms: number) => new LlmError('google', 'rate_limit', 'quota', 429, { retryAfterMs: ms });
    vendors.google.script = [limited(40_000), { text: 'hi' }];
    expect(await brain.call({ role: 'research' }, ask)).toMatchObject({ text: 'hi', provider: 'google' });
    expect(sleeps.delays).toEqual([40_000]);

    sleeps.delays.length = 0;
    vendors.google.script = [limited(6 * 60 * 60_000)];
    expect(await brain.call({ role: 'research' }, ask)).toMatchObject({ provider: 'anthropic' });
    expect(sleeps.delays).toEqual([]);
  });

  it('records the usage a failed attempt was already billed for, then the answer', async () => {
    const { brain, t, vendors } = await setup({ app: { google: KEY.google } });
    const billed = { inputTokens: 40_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 2_000, costUsd: 0 };
    vendors.google.script = [new LlmError('google', 'overloaded', 'busy', 503, { billedUsage: billed, billedModel: 'g-served' }), { text: 'hi' }];
    await brain.call({ role: 'fast', runId: 'run_1' }, ask);
    const rows = await usageRows(t);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ provider: 'google', model: 'g-served', role: 'fast', run_id: 'run_1', input_tokens: 40_000, output_tokens: 2_000 });
    expect(rows[0].cost_usd).toBeCloseTo(estimateCost(PROVIDER_PRICING.google, 'g-served', billed), 9);
  });

  it('falls back to the next provider once retries are exhausted', async () => {
    const { brain, vendors } = await setup({ app: { google: KEY.google, anthropic: KEY.anthropic } });
    vendors.google.script = Array.from({ length: 4 }, () => fail('google', 'network', 'socket hang up'));
    const res = await brain.call({ role: 'research' }, ask);
    expect(res.provider).toBe('anthropic');
    expect(res.model).toBe('a-research');
    expect(vendors.google.calls).toHaveLength(4);
    expectBackoff([1_000, 4_000, 10_000]);
    expect((await brain.status()).find((s) => s.id === 'google')?.lastError).toBe('socket hang up');
  });

  it('falls back on an auth error without retrying', async () => {
    const { brain, vendors } = await setup({ app: { anthropic: KEY.anthropic, openai: KEY.openai } });
    vendors.anthropic.script = [fail('anthropic', 'auth', 'invalid x-api-key', 401)];
    const res = await brain.call({ role: 'agent' }, ask);
    expect(res.provider).toBe('openai');
    expect(vendors.anthropic.calls).toHaveLength(1);
    expect(sleeps.delays).toEqual([]);
    expect((await brain.status()).find((s) => s.id === 'anthropic')?.lastError).toBe('invalid x-api-key');
  });

  it("moves from an unknown pinned model to the provider's default", async () => {
    const { brain, t, vendors } = await setup({ app: { google: KEY.google } });
    await t.settings.update({ models: { agent: { provider: 'google', model: 'g-retired' } } });
    vendors.google.script = [fail('google', 'invalid_request', 'models/g-retired is not found for API version v1beta', 404)];
    const res = await brain.call({ role: 'agent' }, ask);
    expect(vendors.google.calls.map((c) => c.model)).toEqual(['g-retired', 'g-agent']);
    expect(res.model).toBe('g-agent');
  });

  it('does not retry or reroute other invalid requests', async () => {
    const { brain, vendors } = await setup({ app: { anthropic: KEY.anthropic, openai: KEY.openai } });
    vendors.anthropic.script = [fail('anthropic', 'invalid_request', 'tools.0.input_schema: invalid', 400)];
    await expect(brain.call({ role: 'agent' }, ask)).rejects.toMatchObject({ kind: 'invalid_request', provider: 'anthropic' });
    expect(vendors.anthropic.calls).toHaveLength(1);
    expect(vendors.openai.calls).toHaveLength(0);
  });

  it('returns a refusal to the caller instead of crossing providers', async () => {
    const { brain, t, vendors } = await setup({ app: { anthropic: KEY.anthropic, openai: KEY.openai } });
    vendors.anthropic.script = [{ text: '', stop: 'refusal' }];
    const res = await brain.call({ role: 'agent' }, ask);
    expect(res).toMatchObject({ provider: 'anthropic', stop: 'refusal' });
    expect(vendors.openai.calls).toHaveLength(0);
    expect(await usageRows(t)).toHaveLength(1);
  });

  it('stops at once when aborted during backoff', async () => {
    const { brain, vendors } = await setup({ app: { google: KEY.google, anthropic: KEY.anthropic } });
    const ctl = new AbortController();
    vendors.google.script = [
      () => {
        ctl.abort();
        return fail('google', 'rate_limit');
      },
    ];
    await expect(brain.call({ role: 'research' }, { ...ask, signal: ctl.signal })).rejects.toMatchObject({ kind: 'aborted' });
    expect(vendors.google.calls).toHaveLength(1);
    expect(vendors.anthropic.calls).toHaveLength(0);
  });

  it("blocks every kind of call once today's spend reaches the daily budget", async () => {
    const { brain, t, vendors } = await setup({ app: { google: KEY.google } });
    await t.settings.update({ dailyBudgetUsd: 1 });
    await t.db.query(`INSERT INTO usage (ts, provider, model, cost_usd) VALUES (now() - interval '3 days', 'google', 'old', 50)`);
    expect(await brain.spentToday()).toBe(0);
    await brain.call({ role: 'fast' }, ask);
    await t.repos.usage.add({ provider: 'google', model: 'x', inputTokens: 0, outputTokens: 0, costUsd: 0.5 });
    const spent = await brain.spentToday();
    expect(spent).toBeGreaterThan(0.5);
    await t.settings.update({ dailyBudgetUsd: spent }); // reaching the budget exactly is enough to block
    const calls = vendors.google.calls.length;
    await expect(brain.call({ role: 'fast' }, ask)).rejects.toBeInstanceOf(BudgetExceededError);
    await expect(brain.json({ role: 'fast' }, ask, z.object({}))).rejects.toBeInstanceOf(BudgetExceededError);
    await expect(brain.search({}, 'pricing of x')).rejects.toBeInstanceOf(BudgetExceededError);
    await expect(brain.image({}, { prompt: 'a cat' })).rejects.toBeInstanceOf(BudgetExceededError);
    await expect(brain.video({}, { url: 'https://youtu.be/x', question: 'q' })).rejects.toBeInstanceOf(BudgetExceededError);
    await expect(brain.deepResearch({}, { question: 'q' })).rejects.toBeInstanceOf(BudgetExceededError);
    expect(vendors.google.calls).toHaveLength(calls);
    expect(vendors.google.image).not.toHaveBeenCalled();
  });

  it('records a usage row with the estimated cost', async () => {
    const { brain, t, vendors } = await setup({ app: { google: KEY.google } });
    const usage = { inputTokens: 10_000, cachedInputTokens: 2_000, cacheWriteTokens: 0, outputTokens: 500, costUsd: 0 };
    vendors.google.script = [{ model: 'g-served', usage }];
    const res = await brain.call({ role: 'agent', campaignId: 'cmp_1', runId: 'run_1' }, ask);
    const cost = estimateCost(PROVIDER_PRICING.google, 'g-served', usage);
    expect(cost).toBeGreaterThan(0);
    expect(res.usage).toEqual({ ...usage, costUsd: cost });
    expect(await usageRows(t)).toEqual([
      { provider: 'google', model: 'g-served', role: 'agent', run_id: 'run_1', campaign_id: 'cmp_1', input_tokens: 10_000, cached_tokens: 2_000, output_tokens: 500, cost_usd: cost },
    ]);
    expect(await brain.spentToday()).toBeCloseTo(cost, 9);
  });

  it('keeps the key out of errors, status and logs', async () => {
    const { brain, vendors, logs } = await setup({ app: { google: KEY.google } });
    vendors.google.script = [fail('google', 'invalid_request', `bad request for key ${KEY.google}`, 400)];
    const err = await brain.call({ role: 'fast' }, ask).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).message).not.toContain(KEY.google);
    expect(JSON.stringify(await brain.status())).not.toContain(KEY.google);
    expect(logs.join('\n')).not.toContain(KEY.google);
  });
});

describe('brain: json', () => {
  const schema = z.object({ name: z.string() });

  it('asks for JSON, validates it and retries once with the validation error', async () => {
    const { brain, t, vendors } = await setup({ app: { google: KEY.google } });
    vendors.google.script = [{ text: '{"name": 5}' }, { text: '```json\n{"name": "Acme"}\n```' }];
    expect(await brain.json({ role: 'fast' }, ask, schema)).toEqual({ name: 'Acme' });
    const [first, second] = vendors.google.calls;
    expect(first.json).toBe(true);
    expect(second.json).toBe(true);
    expect(second.parts).toHaveLength(2);
    const note = second.parts[1];
    expect(note.type === 'text' && note.text).toContain('{"name": 5}');
    expect(note.type === 'text' && note.text).toMatch(/name/);
    expect(await usageRows(t)).toHaveLength(2);
  });

  it('throws an LlmError when the retry is unusable too, and does not retry a refusal', async () => {
    const { brain, vendors } = await setup({ app: { google: KEY.google } });
    vendors.google.script = [{ text: 'no json here' }, { text: 'still none' }];
    await expect(brain.json({ role: 'fast' }, ask, schema)).rejects.toMatchObject({ name: 'LlmError', kind: 'unknown', provider: 'google' });
    vendors.google.script = [{ text: '', stop: 'refusal' }];
    await expect(brain.json({ role: 'fast' }, ask, schema)).rejects.toMatchObject({ kind: 'unknown' });
    expect(vendors.google.calls).toHaveLength(3);
  });
});

describe('brain: capabilities', () => {
  it('searches through the research role with web search on any provider', async () => {
    const { brain, t, vendors } = await setup({ app: { anthropic: KEY.anthropic } });
    expect(await brain.can('search')).toBe(true);
    expect(await brain.can('image')).toBe(false);
    expect(await brain.can('video')).toBe(false);
    expect(await brain.can('deepResearch')).toBe(false);
    vendors.anthropic.script = [{ text: ' Acme costs $49. ', citations: [{ url: 'https://acme.test/pricing', title: 'Pricing' }] }];
    const res = await brain.search({ campaignId: 'cmp_1' }, 'acme pricing');
    expect(res).toEqual({ answer: 'Acme costs $49.', citations: [{ url: 'https://acme.test/pricing', title: 'Pricing' }] });
    const req = vendors.anthropic.calls[0];
    expect(req).toMatchObject({ model: 'a-research', webSearch: true, parts: [{ type: 'text', text: 'acme pricing' }] });
    expect(req.system.length).toBeGreaterThan(20);
    expect((await usageRows(t))[0]).toMatchObject({ role: 'research', campaign_id: 'cmp_1' });
    await expect(brain.image({}, { prompt: 'x' })).rejects.toBeInstanceOf(NoProviderError);
    await expect(brain.video({}, { url: 'https://youtu.be/x', question: 'q' })).rejects.toBeInstanceOf(NoProviderError);
    await expect(brain.deepResearch({}, { question: 'q' })).rejects.toBeInstanceOf(NoProviderError);
  });

  it('routes image, video and deep research to providers that implement them and prices them', async () => {
    const { brain, t, vendors } = await setup({ app: { anthropic: KEY.anthropic, google: KEY.google } });
    for (const cap of ['search', 'image', 'video', 'deepResearch'] as const) expect(await brain.can(cap)).toBe(true);

    const img = await brain.image({ runId: 'run_1' }, { prompt: 'a red bicycle', aspectRatio: '16:9' });
    expect(vendors.google.image).toHaveBeenCalledWith(expect.objectContaining({ model: 'g-image', prompt: 'a red bicycle', aspectRatio: '16:9' }));
    expect(img.usage.costUsd).toBe(estimateImageCost(PROVIDER_PRICING.google, 'g-image-served'));

    const vid = await brain.video({}, { url: 'https://youtu.be/abc', question: 'what is shown?' });
    expect(vendors.google.video).toHaveBeenCalledWith(expect.objectContaining({ model: 'g-research', url: 'https://youtu.be/abc' }));
    expect(vid.text).toBe('about https://youtu.be/abc');

    const progress: string[] = [];
    const flat = await brain.deepResearch({}, { question: 'market size', onProgress: (n) => progress.push(n) });
    expect(flat.report).toBe('report: market size');
    expect(flat.usage.costUsd).toBe(PROVIDER_PRICING.google.deepResearchFlat ?? 5);
    expect(vendors.google.research.mock.calls[0][0].onProgress).toBeTypeOf('function');

    const tokens = { inputTokens: 50_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 8_000, costUsd: 0 };
    vendors.google.research.mockResolvedValueOnce({ report: 'r', citations: [], usage: tokens, model: 'deep-model' });
    const metered = await brain.deepResearch({}, { question: 'q' });
    expect(metered.usage.costUsd).toBe(estimateCost(PROVIDER_PRICING.google, 'deep-model', tokens));

    const rows = await usageRows(t);
    expect(rows.map((r) => [r.provider, r.role])).toEqual([
      ['google', 'image'],
      ['google', 'research'],
      ['google', 'research'],
      ['google', 'research'],
    ]);
    expect(rows[0]).toMatchObject({ run_id: 'run_1', model: 'g-image-served', cost_usd: img.usage.costUsd });
  });

  it('charges a deep research run that was billed but failed (e.g. cancelled at its deadline)', async () => {
    const { brain, t, vendors } = await setup({ app: { google: KEY.google } });
    await t.settings.update({ dailyBudgetUsd: 10 });
    vendors.google.research.mockRejectedValueOnce(
      new LlmError('google', 'unknown', 'Deep research did not finish within 20 minutes', undefined, { billedUsage: { ...ZERO_USAGE }, billedModel: 'deep-model' }),
    );
    await expect(brain.deepResearch({ campaignId: 'cmp_1' }, { question: 'q' })).rejects.toThrow(/did not finish/);
    const rows = await usageRows(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: 'google', model: 'deep-model', role: 'research', campaign_id: 'cmp_1' });
    // No token counts: the flat per-run price is charged so the budget sees the spend.
    expect(rows[0].cost_usd).toBe(PROVIDER_PRICING.google.deepResearchFlat ?? 5);
    expect(await brain.spentToday()).toBeCloseTo(PROVIDER_PRICING.google.deepResearchFlat ?? 5, 9);

    // A run rejected before it started (no billed usage) costs nothing.
    vendors.google.research.mockRejectedValueOnce(new LlmError('google', 'auth', 'billing', 402));
    await expect(brain.deepResearch({}, { question: 'q' })).rejects.toMatchObject({ kind: 'auth' });
    expect(await usageRows(t)).toHaveLength(1);
  });

  it('falls back to another image provider when the first rejects its key', async () => {
    const { brain, vendors } = await setup({ app: { openai: KEY.openai, google: KEY.google } });
    vendors.google.image.mockRejectedValueOnce(fail('google', 'auth', 'API key expired', 403));
    const img = await brain.image({}, { prompt: 'logo' });
    expect(img.model).toBe('o-image-served');
    expect(vendors.openai.image).toHaveBeenCalledTimes(1);
  });
});
