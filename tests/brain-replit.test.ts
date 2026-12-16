import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelRole, ProviderId } from '../shared/types';
import { createBrain } from '../server/llm/brain';
import { estimateCost, priceFor } from '../server/llm/pricing';
import { PROVIDER_PRICING } from '../server/llm/providers';
import { REPLIT_DEFAULTS, REPLIT_MODELS, detectReplitAi, isReplitModel, scrubGateway, type ReplitEndpoint } from '../server/llm/replit';
import {
  LlmError,
  ZERO_USAGE,
  type Brain,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type ProviderEndpoint,
  type ProviderFactory,
  type VideoRequest,
} from '../server/llm/types';
import { BudgetExceededError, NoProviderError } from '../server/util/errors';
import type { Logger } from '../server/util/log';
import { createTestBase, type TestBase } from './helpers';

/**
 * Replit AI Integrations in the brain: detection, which source pays (own keys or Replit credits), defaults and pins per
 * source, capability fallback across sources, usage attribution and the budget. Vendors are fakes that record how
 * their adapter was built (key and endpoint), like the real adapters they answer with Replit's defaults in Replit mode.
 */

vi.mock('../server/util/misc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../server/util/misc')>();
  return { ...actual, sleep: async () => undefined };
});

const OWN = { anthropic: 'sk-ant-own-key-0001', openai: 'sk-openai-own-key-0002', google: 'AIza-own-google-key-0003' } as const;
const GATEWAY: Record<ProviderId, ReplitEndpoint> = {
  anthropic: { apiKey: 'replit-anthropic-token-XYZ', baseUrl: 'http://localhost:1106/modelfarm/anthropic' },
  openai: { apiKey: 'replit-openai-token-XYZ', baseUrl: 'http://localhost:1106/modelfarm/openai' },
  google: { apiKey: 'replit-gemini-token-XYZ', baseUrl: 'http://localhost:1106/modelfarm/gemini' },
};

interface Build {
  key: string;
  endpoint?: ProviderEndpoint;
  args: number;
}

class FakeVendor {
  builds: Build[] = [];
  calls: { req: LlmRequest; replit: boolean }[] = [];
  videos: { req: VideoRequest; replit: boolean }[] = [];
  /** call() outcomes per mode (default: an answer). */
  fail: { keys?: Error; replit?: Error } = {};
  refuse = false;

  constructor(
    readonly id: ProviderId,
    readonly caps: { keys: { video?: boolean; image?: boolean }; replit: { video?: boolean; image?: boolean; search?: boolean } },
  ) {}

  factory: ProviderFactory = (...args: Parameters<ProviderFactory>) => {
    const [key, endpoint] = args;
    this.builds.push({ key, endpoint, args: args.length });
    const replit = endpoint?.profile === 'replit';
    const defaults: Partial<Record<ModelRole, string>> = replit ? REPLIT_DEFAULTS[this.id] : { agent: `${this.id}-own-agent`, fast: `${this.id}-own-fast`, research: `${this.id}-own-research`, image: `${this.id}-own-image` };
    const caps = replit ? this.caps.replit : this.caps.keys;
    const provider: LlmProvider = {
      id: this.id,
      call: async (req): Promise<LlmResponse> => {
        this.calls.push({ req, replit });
        const err = replit ? this.fail.replit : this.fail.keys;
        if (err) throw err;
        if (this.refuse) return { text: '', toolCalls: [], stop: 'refusal', model: req.model, usage: { ...ZERO_USAGE, inputTokens: 10 }, citations: [] };
        return { text: 'ok', toolCalls: [], stop: 'end', model: req.model, usage: { ...ZERO_USAGE, inputTokens: 1000, outputTokens: 100 }, citations: [] };
      },
      listModels: async () => [{ id: replit ? 'gateway-listed-model' : `${this.id}-listed`, label: 'Listed', provider: this.id }],
      validate: async () => undefined,
      defaults: () => ({ ...defaults }),
    };
    if (replit) (provider as { webSearch?: boolean }).webSearch = this.caps.replit.search === true;
    if (caps.image) provider.generateImage = async (req) => ({ mime: 'image/png', data: Buffer.from('png'), model: req.model, usage: { ...ZERO_USAGE } });
    if (caps.video) {
      provider.analyzeVideo = async (req) => {
        this.videos.push({ req, replit });
        return { text: 'video notes', toolCalls: [], stop: 'end', model: req.model, usage: { ...ZERO_USAGE, inputTokens: 500, outputTokens: 50 }, citations: [] };
      };
    }
    return provider;
  };
}

interface Harness {
  t: TestBase;
  brain: Brain;
  vendors: Record<ProviderId, FakeVendor>;
  logs: string[];
}
let current: Harness | null = null;

async function setup(opts: { own?: Partial<Record<ProviderId, string>>; replit?: ProviderId[]; aiSource?: 'keys' | 'replit' | null } = {}): Promise<Harness> {
  const replitAi = Object.fromEntries((opts.replit ?? []).map((id) => [id, GATEWAY[id]]));
  const t = await createTestBase({ replitAi, isReplit: true });
  for (const [id, key] of Object.entries(opts.own ?? {})) await t.repos.secrets.set(`key:${id}`, key);
  if (opts.aiSource !== undefined) await t.settings.update({ aiSource: opts.aiSource });
  // As documented by Replit: Anthropic has web search there, Google and OpenAI generate images; nothing analyses video.
  const vendors: Record<ProviderId, FakeVendor> = {
    anthropic: new FakeVendor('anthropic', { keys: {}, replit: { search: true } }),
    openai: new FakeVendor('openai', { keys: { image: true }, replit: { image: true } }),
    google: new FakeVendor('google', { keys: { image: true, video: true }, replit: { image: true } }),
  };
  const logs: string[] = [];
  const write = (msg: string) => logs.push(msg);
  const log: Logger = { debug: write, info: write, warn: write, error: write, child: () => log };
  const factories = { anthropic: vendors.anthropic.factory, openai: vendors.openai.factory, google: vendors.google.factory };
  current = { t, brain: createBrain({ repos: t.repos, settings: t.settings, config: t.config, factories, log }), vendors, logs };
  return current;
}

async function usageRows(t: TestBase) {
  return t.db.query<{ provider: string; model: string; role: string; billing: string; cost_usd: number }>('SELECT provider, model, role, billing, cost_usd FROM usage ORDER BY id');
}

const ask = { system: 'sys', parts: [{ type: 'text' as const, text: 'hello' }] };

afterEach(async () => {
  await current?.t.close();
  current = null;
});

describe('Replit AI: detection from the environment', () => {
  const url = 'http://localhost:1106/modelfarm/openai';

  it('needs the token and the base address together, for each provider', () => {
    expect(detectReplitAi({ AI_INTEGRATIONS_OPENAI_API_KEY: 'tok', AI_INTEGRATIONS_OPENAI_BASE_URL: url })).toEqual({ openai: { apiKey: 'tok', baseUrl: url } });
    expect(detectReplitAi({ AI_INTEGRATIONS_OPENAI_API_KEY: 'tok' })).toEqual({});
    expect(detectReplitAi({ AI_INTEGRATIONS_OPENAI_BASE_URL: url })).toEqual({});
    expect(detectReplitAi({ AI_INTEGRATIONS_OPENAI_API_KEY: '  ', AI_INTEGRATIONS_OPENAI_BASE_URL: url })).toEqual({});
    expect(detectReplitAi({})).toEqual({});
  });

  it('accepts GEMINI and GOOGLE for Google, other reasonable spellings, and trims a trailing slash', () => {
    expect(detectReplitAi({ AI_INTEGRATIONS_GEMINI_API_KEY: 'g', AI_INTEGRATIONS_GEMINI_BASE_URL: 'http://localhost:1106/modelfarm/gemini/' })).toEqual({
      google: { apiKey: 'g', baseUrl: 'http://localhost:1106/modelfarm/gemini' },
    });
    expect(detectReplitAi({ AI_INTEGRATIONS_GOOGLE_API_KEY: 'g', AI_INTEGRATIONS_GOOGLE_BASE_URL: 'https://gw.example/google' })).toEqual({
      google: { apiKey: 'g', baseUrl: 'https://gw.example/google' },
    });
    expect(detectReplitAi({ REPLIT_AI_INTEGRATIONS_ANTHROPIC_KEY: 'a', REPLIT_AI_INTEGRATIONS_ANTHROPIC_BASEURL: 'http://127.0.0.1:1106/a' })).toEqual({
      anthropic: { apiKey: 'a', baseUrl: 'http://127.0.0.1:1106/a' },
    });
    // Token and address must come from the same spelling.
    expect(detectReplitAi({ AI_INTEGRATIONS_GEMINI_API_KEY: 'g', AI_INTEGRATIONS_GOOGLE_BASE_URL: 'https://gw.example/google' })).toEqual({});
  });

  it('rejects an address that is not http(s) and ignores OpenRouter', () => {
    expect(detectReplitAi({ AI_INTEGRATIONS_OPENAI_API_KEY: 'tok', AI_INTEGRATIONS_OPENAI_BASE_URL: 'localhost:1106' })).toEqual({});
    expect(detectReplitAi({ AI_INTEGRATIONS_OPENAI_API_KEY: 'tok', AI_INTEGRATIONS_OPENAI_BASE_URL: 'file:///etc/passwd' })).toEqual({});
    expect(detectReplitAi({ AI_INTEGRATIONS_OPENROUTER_API_KEY: 'tok', AI_INTEGRATIONS_OPENROUTER_BASE_URL: url })).toEqual({});
  });

  it('scrubs the token, the gateway address and any host:port from messages', () => {
    const msg = `connect ECONNREFUSED 127.0.0.1:1106 calling ${GATEWAY.openai.baseUrl}/responses with ${GATEWAY.openai.apiKey}; see https://status.example.com/x`;
    const out = scrubGateway(msg, GATEWAY.openai);
    expect(out).not.toContain('1106');
    expect(out).not.toContain('localhost');
    expect(out).not.toContain(GATEWAY.openai.apiKey);
    expect(out).not.toContain('status.example.com');
    expect(out).toContain('ECONNREFUSED');
  });
});

describe('Replit AI: which source pays', () => {
  it('a new owner on Replit without any key runs on Replit automatically, with Replit defaults and the gateway token', async () => {
    const { brain, t, vendors } = await setup({ replit: ['anthropic', 'openai', 'google'] });
    const ai = await brain.aiStatus();
    expect(ai).toMatchObject({ chosen: null, active: 'replit', replit: { available: true, providers: ['anthropic', 'openai', 'google'], onReplit: true }, keys: { providers: [] } });
    expect(await brain.providers()).toEqual(['anthropic', 'openai', 'google']);
    expect(await brain.resolve('agent')).toEqual({ provider: 'anthropic', model: 'claude-opus-5' });
    expect(await brain.resolve('fast')).toEqual({ provider: 'anthropic', model: 'claude-haiku-4-5' });
    expect(await brain.resolve('research')).toEqual({ provider: 'anthropic', model: 'claude-opus-5' });
    expect(await brain.resolve('image')).toEqual({ provider: 'google', model: 'gemini-3-pro-image' });
    const res = await brain.call({ role: 'agent' }, ask);
    expect(res).toMatchObject({ provider: 'anthropic', model: 'claude-opus-5', billing: 'replit' });
    expect(vendors.anthropic.builds).toEqual([{ key: GATEWAY.anthropic.apiKey, endpoint: { baseUrl: GATEWAY.anthropic.baseUrl, profile: 'replit' }, args: 2 }]);
    expect(vendors.google.builds[0]?.endpoint).toEqual({ baseUrl: GATEWAY.google.baseUrl, profile: 'replit', apiVersion: '' });
    expect(await usageRows(t)).toEqual([{ provider: 'anthropic', model: 'claude-opus-5', role: 'agent', billing: 'replit', cost_usd: expect.any(Number) }]);
  });

  it('own keys stay the default when the owner has any; the switch moves every job and loses nothing', async () => {
    const { brain, t, vendors } = await setup({ own: { anthropic: OWN.anthropic }, replit: ['anthropic', 'openai'] });
    expect((await brain.aiStatus()).active).toBe('keys');
    expect(await brain.resolve('agent')).toEqual({ provider: 'anthropic', model: 'anthropic-own-agent' });
    await brain.call({ role: 'agent' }, ask);

    await t.settings.update({ aiSource: 'replit' });
    expect(await brain.aiStatus()).toMatchObject({ chosen: 'replit', active: 'replit', keys: { providers: ['anthropic'] } });
    expect(await brain.resolve('agent')).toEqual({ provider: 'anthropic', model: 'claude-opus-5' });
    await brain.call({ role: 'agent' }, ask);
    // The own key is still saved and reported while Replit pays.
    const status = (await brain.status()).find((s) => s.id === 'anthropic')!;
    expect(status).toMatchObject({ configured: true, source: 'app', keyHint: '0001', activeSource: 'replit', replit: { available: true } });
    expect(await t.repos.secrets.get('key:anthropic')).toBe(OWN.anthropic);

    await t.settings.update({ aiSource: 'keys' });
    expect(await brain.resolve('agent')).toEqual({ provider: 'anthropic', model: 'anthropic-own-agent' });
    await brain.call({ role: 'agent' }, ask);

    // The owner's key only ever went to the own-key adapter (built with one argument), the token only to the gateway.
    for (const b of vendors.anthropic.builds) {
      if (b.endpoint) expect(b).toEqual({ key: GATEWAY.anthropic.apiKey, endpoint: { baseUrl: GATEWAY.anthropic.baseUrl, profile: 'replit' }, args: 2 });
      else expect(b).toEqual({ key: OWN.anthropic, args: 1 });
    }
    expect(vendors.anthropic.calls.map((c) => c.replit)).toEqual([false, true, false]);
    expect((await usageRows(t)).map((r) => r.billing)).toEqual(['keys', 'replit', 'keys']);
  });

  it('an explicit choice is kept even when that source has nothing: the other one is never used for the jobs', async () => {
    const noReplit = await setup({ own: { openai: OWN.openai }, aiSource: 'replit' });
    expect(await noReplit.brain.aiStatus()).toMatchObject({ chosen: 'replit', active: 'replit', replit: { available: false } });
    expect(await noReplit.brain.providers()).toEqual([]);
    const err = await noReplit.brain.call({ role: 'agent' }, ask).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoProviderError);
    expect((err as Error).message).toMatch(/Replit AI is selected/);
    expect(noReplit.vendors.openai.calls).toEqual([]);
    expect((await noReplit.brain.aiStatus()).notes.join(' ')).toMatch(/not available to this app/);
    await noReplit.t.close();

    const noKeys = await setup({ replit: ['openai'], aiSource: 'keys' });
    expect(await noKeys.brain.aiStatus()).toMatchObject({ chosen: 'keys', active: 'keys' });
    await expect(noKeys.brain.call({ role: 'agent' }, ask)).rejects.toBeInstanceOf(NoProviderError);
    expect(noKeys.vendors.openai.calls).toEqual([]);
  });

  it('keeps the role order of Replit mode and falls back between Replit providers like it does between keys', async () => {
    const { brain, vendors, t } = await setup({ replit: ['anthropic', 'openai'] });
    vendors.anthropic.fail.replit = new LlmError('anthropic', 'auth', `401 from ${GATEWAY.anthropic.baseUrl}: bad token ${GATEWAY.anthropic.apiKey}`, 401);
    const res = await brain.call({ role: 'agent' }, ask);
    expect(res).toMatchObject({ provider: 'openai', model: 'gpt-6-astra', billing: 'replit' });
    // The gateway's address and token never reach the status (and so the dashboard).
    const status = JSON.stringify(await brain.status()) + JSON.stringify(await brain.aiStatus());
    expect(status).not.toContain(GATEWAY.anthropic.apiKey);
    expect(status).not.toContain('localhost:1106');
    expect((await brain.status()).find((s) => s.id === 'anthropic')?.replit?.lastError).toMatch(/bad token \[gateway\]/);
    expect((await usageRows(t)).map((r) => `${r.provider}:${r.billing}`)).toEqual(['openai:replit']);
  });

  it('never falls back after a refusal in Replit mode either', async () => {
    const { brain, vendors } = await setup({ replit: ['anthropic', 'openai'] });
    vendors.anthropic.refuse = true;
    const res = await brain.call({ role: 'agent' }, ask);
    expect(res).toMatchObject({ provider: 'anthropic', stop: 'refusal', billing: 'replit' });
    expect(vendors.openai.calls).toEqual([]);
  });
});

describe('Replit AI: pinned models per source', () => {
  it('own-key pins are never sent to Replit; Replit pins are used only when Replit offers the model', async () => {
    const { brain, t, vendors } = await setup({ own: { anthropic: OWN.anthropic }, replit: ['anthropic'], aiSource: 'replit' });
    await t.settings.update({ models: { agent: { provider: 'anthropic', model: 'claude-opus-5-5' } } });
    expect(await brain.resolve('agent')).toEqual({ provider: 'anthropic', model: 'claude-opus-5' });

    await t.settings.update({ replitModels: { agent: { provider: 'anthropic', model: 'claude-sonnet-5' }, fast: { provider: 'anthropic', model: 'claude-haiku-5-5' } } });
    expect(await brain.resolve('agent')).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5' });
    // claude-haiku-5-5 is not on Replit's list: the Replit default runs instead, and the log says why once.
    expect(await brain.resolve('fast')).toEqual({ provider: 'anthropic', model: 'claude-haiku-4-5' });
    await brain.resolve('fast');
    expect(current!.logs.filter((l) => l.includes('claude-haiku-5-5 is pinned'))).toHaveLength(1);
    // A model the gateway itself lists counts as offered.
    await t.settings.update({ replitModels: { fast: { provider: 'anthropic', model: 'gateway-listed-model' } } });
    await brain.models('anthropic', 'replit');
    expect(await brain.resolve('fast')).toEqual({ provider: 'anthropic', model: 'gateway-listed-model' });

    await brain.call({ role: 'agent' }, ask);
    expect(vendors.anthropic.calls.at(-1)).toMatchObject({ replit: true, req: { model: 'claude-sonnet-5' } });

    await t.settings.update({ aiSource: 'keys' });
    expect(await brain.resolve('agent')).toEqual({ provider: 'anthropic', model: 'claude-opus-5-5' });
  });

  it('lists the models of each source separately', async () => {
    const { brain } = await setup({ own: { anthropic: OWN.anthropic }, replit: ['anthropic'] });
    expect((await brain.models('anthropic')).map((m) => m.id)).toEqual(['anthropic-listed']);
    expect((await brain.models('anthropic', 'replit')).map((m) => m.id)).toEqual(['gateway-listed-model']);
    expect(await brain.models('openai', 'replit')).toEqual([]);
  });
});

describe('Replit AI: capabilities across sources', () => {
  it('borrows what Replit does not offer from the own keys, says so, and bills it to the key', async () => {
    const { brain, t, vendors } = await setup({ own: { google: OWN.google }, replit: ['anthropic', 'google'], aiSource: 'replit' });
    const ai = await brain.aiStatus();
    expect(ai.borrowed).toEqual({ video: 'keys' });
    expect(ai.unavailable).toEqual(['deepResearch']);
    expect(ai.notes.join(' ')).toMatch(/YouTube video analysis is not available through Replit AI \(billed to your Replit credits\), so it uses your own API keys/);
    expect(await brain.can('video')).toBe(true);
    expect(await brain.can('search')).toBe(true);
    expect(await brain.can('deepResearch')).toBe(false);

    await brain.video({}, { url: 'https://www.youtube.com/watch?v=abcdefghijk', question: 'What is shown?' });
    expect(vendors.google.videos).toEqual([expect.objectContaining({ replit: false, req: expect.objectContaining({ model: 'google-own-research' }) })]);
    await brain.call({ role: 'agent' }, ask);
    expect((await usageRows(t)).map((r) => `${r.role}:${r.billing}`)).toEqual(['research:keys', 'agent:replit']);
    expect(current!.logs.some((l) => /YouTube video analysis is not available through Replit/.test(l))).toBe(true);
  });

  it('routes a web search to a source that has one, and the reverse direction works too', async () => {
    // Replit through OpenAI only: no documented web search there, so the own Anthropic key searches.
    const a = await setup({ own: { anthropic: OWN.anthropic }, replit: ['openai'], aiSource: 'replit' });
    expect((await a.brain.aiStatus()).borrowed.search).toBe('keys');
    await a.brain.search({}, 'rainmaker pricing');
    expect(a.vendors.anthropic.calls).toEqual([expect.objectContaining({ replit: false })]);
    expect(a.vendors.openai.calls).toEqual([]);
    expect(await a.brain.resolve('agent')).toEqual({ provider: 'openai', model: 'gpt-6-astra' });
    await a.t.close();

    // Own keys chosen, but no own key can make images: Replit's image model does.
    const b = await setup({ own: { anthropic: OWN.anthropic }, replit: ['google'], aiSource: 'keys' });
    expect((await b.brain.aiStatus()).borrowed.image).toBe('replit');
    const img = await b.brain.image({}, { prompt: 'a dog walker' });
    expect(img.model).toBe('gemini-3-pro-image');
    expect((await usageRows(b.t)).map((r) => `${r.provider}:${r.role}:${r.billing}`)).toEqual(['google:image:replit']);
  });

  it('a capability is unavailable when no source offers it', async () => {
    const { brain } = await setup({ replit: ['anthropic'] });
    const ai = await brain.aiStatus();
    expect(ai.unavailable).toEqual(['image', 'video', 'deepResearch']);
    expect(ai.notes.join(' ')).toMatch(/Image generation, YouTube video analysis and deep research are not available/);
    await expect(brain.image({}, { prompt: 'x' })).rejects.toBeInstanceOf(NoProviderError);
  });
});

describe('Replit AI: spend', () => {
  it("prices Replit usage at the providers' public prices and counts it against the same daily budget", async () => {
    const { brain, t } = await setup({ own: { anthropic: OWN.anthropic }, replit: ['anthropic'], aiSource: 'replit' });
    const res = await brain.call({ role: 'agent' }, ask);
    expect(res.usage.costUsd).toBeCloseTo(estimateCost(PROVIDER_PRICING.anthropic, 'claude-opus-5', { inputTokens: 1000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100 }), 9);
    expect(res.usage.costUsd).toBeCloseTo((1000 * 5 + 100 * 25) / 1_000_000, 9);
    await t.settings.update({ dailyBudgetUsd: 0.5 });
    await t.repos.usage.add({ provider: 'anthropic', model: 'claude-opus-5', inputTokens: 0, outputTokens: 0, costUsd: 0.5, billing: 'replit' });
    await expect(brain.call({ role: 'agent' }, ask)).rejects.toBeInstanceOf(BudgetExceededError);
    await t.settings.update({ aiSource: 'keys' });
    await expect(brain.call({ role: 'agent' }, ask)).rejects.toBeInstanceOf(BudgetExceededError);
  });

  it('knows a specific price for every model Replit offers (none falls back to the safety price)', () => {
    for (const id of ['anthropic', 'openai', 'google'] as ProviderId[]) {
      const pricing = PROVIDER_PRICING[id];
      for (const model of REPLIT_MODELS[id].text) {
        expect(priceFor(pricing, model), `${id}/${model}`).not.toBe(pricing.fallback);
      }
      for (const model of REPLIT_MODELS[id].image) {
        expect(Object.keys(pricing.image ?? {}).some((prefix) => model.startsWith(prefix)), `${id}/${model}`).toBe(true);
      }
      for (const model of Object.values(REPLIT_DEFAULTS[id])) expect(isReplitModel(id, model), `${id}/${model}`).toBe(true);
    }
    expect(priceFor(PROVIDER_PRICING.anthropic, 'claude-haiku-4-5')).toMatchObject({ input: 1, output: 5 });
    expect(priceFor(PROVIDER_PRICING.anthropic, 'claude-sonnet-5')).toMatchObject({ input: 2, output: 10 });
    expect(priceFor(PROVIDER_PRICING.openai, 'gpt-6-astra')).toMatchObject({ input: 10, output: 50 });
    expect(priceFor(PROVIDER_PRICING.openai, 'gpt-4.1-nano')).toMatchObject({ input: 0.1, output: 0.4 });
    expect(priceFor(PROVIDER_PRICING.google, 'gemini-3-pro-preview')).toMatchObject({ input: 2, output: 12 });
    expect(priceFor(PROVIDER_PRICING.google, 'gemini-3.1-pro-preview')).toMatchObject({ input: 2, output: 12 });
  });
});
