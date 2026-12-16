import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UsageSummary } from '../../shared/api';
import type { AiStatus, AppSettings, AppState, Campaign, ProviderStatus } from '../../shared/types';
import { CHROMIUM_AVAILABLE, startE2E, type E2E } from './harness';
import { RequestView } from './scripted-provider';
import { PASSWORD, addTask, expectScriptClean, isRun, onboard, waitResting, waitRunEnded } from './si-story';

/**
 * Replit AI on the real stack: a new owner on Replit starts with Replit AI Integrations and no API key of their own,
 * the agent onboards a product and works a task through Replit's gateway (billed to Replit credits), then the owner
 * adds their own key and switches; nothing is lost either way. The scripted vendor stands in for Anthropic in both
 * positions and records which adapter (own key or gateway) each request went through.
 */

const GATEWAY = { apiKey: 'replit-gateway-token-e2e-SECRET', baseUrl: 'http://127.0.0.1:1/modelfarm/anthropic' };
const OWN_KEY = 'sk-ant-own-e2e-key-0123456789SECRET';
const FINISH = (summary: string) => [{ name: 'finish', args: { status: 'done', summary } }];

describe.skipIf(!CHROMIUM_AVAILABLE)('Replit AI: start without a key, then switch to an own key', () => {
  let h: E2E;
  let campaign: Campaign;

  beforeAll(async () => {
    h = await startE2E({ config: { replitAi: { anthropic: GATEWAY }, isReplit: true } });
  }, 180_000);

  afterAll(async () => {
    await h?.stop();
  }, 120_000);

  it('1. the first-run state offers Replit AI, and choosing it needs no key', async () => {
    await h.setup(PASSWORD);
    const state = await h.api.get<AppState>('/api/state');
    expect(state.ai).toMatchObject({ chosen: null, active: 'replit', replit: { available: true, providers: ['anthropic'], onReplit: true }, keys: { providers: [] } });
    expect(state.providers.every((p) => !p.configured)).toBe(true);
    expect(state.providers.find((p) => p.id === 'anthropic')).toMatchObject({ activeSource: 'replit', replit: { available: true, defaults: { agent: 'claude-opus-5' } } });

    // The wizard's "Use Replit credits" choice.
    const settings = await h.api.patch<AppSettings>('/api/settings', { aiSource: 'replit' });
    expect(settings.aiSource).toBe('replit');
    const ai = await h.api.get<AiStatus>('/api/ai');
    expect(ai).toMatchObject({ chosen: 'replit', active: 'replit' });
    expect(ai.notes.join(' ')).toMatch(/billed to your Replit credits|bills the usage to your Replit credits/);
    expect(ai.borrowed).toEqual({});
    expect(ai.unavailable).toEqual(['image', 'video', 'deepResearch']);
    await h.api.patch('/api/settings', { business: { businessName: 'Larkspur Software LLC', email: 'hello@larkspur.example', website: h.sites.business.url('/') } });
  });

  it('2. the agent onboards and works a task through Replit, billed to Replit', async () => {
    campaign = await onboard(h);
    const title = 'Replit A: a small task on Replit credits';
    h.llm.step('A: finish', FINISH('Done through Replit.'), { match: isRun('task', title) });
    const task = await addTask(h, campaign, title, 'Any small task.');
    const { task: done, run } = await waitRunEnded(h, task.id);
    expect(done.status).toBe('done');
    expect(run).toMatchObject({ status: 'completed', provider: 'anthropic', model: 'claude-opus-5' });

    expect(h.llm.calls.length).toBeGreaterThan(0);
    expect(h.llm.calls.every((c) => c.via === 'replit')).toBe(true);
    expect(h.llm.builds.filter((b) => b.via === 'replit')).toEqual([{ via: 'replit', baseUrl: GATEWAY.baseUrl, keyLength: GATEWAY.apiKey.length }]);
    expect(h.llm.validations).toEqual({ accepted: 0, rejected: 0 });

    const rows = await h.deps.db.query<{ model: string; billing: string; cost_usd: number }>('SELECT model, billing, cost_usd FROM usage WHERE run_id = $1', [run.id]);
    expect(rows.map((r) => `${r.model}:${r.billing}`)).toEqual(['claude-opus-5:replit']);
    expect(rows[0]!.cost_usd).toBeGreaterThan(0);
    const usage = await h.api.get<UsageSummary>('/api/usage?days=1');
    expect(usage.rows.every((r) => r.billing === 'replit')).toBe(true);
    expect(usage.bySource?.replit).toBeGreaterThan(0);
    expect(usage.bySource?.keys).toBe(0);
    await waitResting(h);
  });

  it('3. the gateway token and address never reach the dashboard, the events, the log or the database', async () => {
    const bodies = await Promise.all(['/api/state', '/api/providers', '/api/ai', '/api/settings', '/api/events?limit=200', '/api/usage'].map((p) => h.api.get(p)));
    const text = JSON.stringify(bodies) + h.logs.join('\n') + (await h.dbText());
    expect(text).not.toContain(GATEWAY.apiKey);
    expect(text).not.toContain('127.0.0.1:1/modelfarm');
    // And the model never saw them either.
    expect(h.llm.everything()).not.toContain(GATEWAY.apiKey);
  });

  it('4. the owner adds an own key and switches: the next task runs on the own key; switching back loses nothing', async () => {
    const saved = await h.api.put<ProviderStatus>('/api/providers/anthropic/key', { apiKey: OWN_KEY });
    expect(saved).toMatchObject({ configured: true, source: 'app', activeSource: 'replit' }); // still Replit until switched
    await h.api.patch('/api/settings', { aiSource: 'keys' });
    expect(await h.api.get<AiStatus>('/api/ai')).toMatchObject({ chosen: 'keys', active: 'keys', keys: { providers: ['anthropic'] } });

    const title = 'Replit B: a small task on the own key';
    h.llm.step('B: finish', FINISH('Done on the own key.'), { match: isRun('task', title) });
    const before = h.llm.calls.length;
    const task = await addTask(h, campaign, title, 'Any small task.');
    const { task: done, run } = await waitRunEnded(h, task.id);
    expect(done.status).toBe('done');
    expect(run).toMatchObject({ provider: 'anthropic', model: 'claude-opus-5-5' });
    expect(h.llm.calls.slice(before).filter((c) => isRun('task', title)(new RequestView(c.req))).map((c) => c.via)).toEqual(['keys']);
    const rows = await h.deps.db.query<{ model: string; billing: string }>('SELECT model, billing FROM usage WHERE run_id = $1', [run.id]);
    expect(rows).toEqual([{ model: 'claude-opus-5-5', billing: 'keys' }]);

    // The own key went only to the own-key adapter, the gateway token only to the gateway adapter.
    for (const c of h.llm.credentials) expect(c.key).toBe(c.via === 'replit' ? GATEWAY.apiKey : OWN_KEY);

    // Back to Replit: the own key stays saved and shown.
    await h.api.patch('/api/settings', { aiSource: 'replit' });
    const providers = await h.api.get<ProviderStatus[]>('/api/providers');
    expect(providers.find((p) => p.id === 'anthropic')).toMatchObject({ configured: true, source: 'app', keyHint: 'CRET', activeSource: 'replit' });
    const usage = await h.api.get<UsageSummary>('/api/usage?days=1');
    expect(usage.bySource?.keys).toBeGreaterThan(0);
    expect(usage.bySource?.replit).toBeGreaterThan(0);
    await waitResting(h);
    expectScriptClean(h);
  });
});
