import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Campaign } from '../../shared/types';
import { LlmError } from '../../server/llm/types';
import { CHROMIUM_AVAILABLE, startE2E, type E2E } from './harness';

/**
 * Checks of the harness contract itself: the private-address guards stay active for everything but the fixture host,
 * the scripted provider records/defaults/fails as documented through the real brain, and restart() keeps the
 * database, the owner's session and the browser's sign-ins across a redeploy on a fresh disk.
 */
describe.skipIf(!CHROMIUM_AVAILABLE)('e2e harness', () => {
  let h: E2E;

  beforeAll(async () => {
    h = await startE2E();
    await h.setup('harness password 123');
  }, 120_000);

  afterAll(async () => {
    await h?.stop();
  }, 120_000);

  it('opens the fixture host but keeps every other private address blocked (browser and fetcher)', async () => {
    const { browser, research } = h.deps;
    const ok = await browser.navigate(h.sites.business.url('/pricing'));
    expect(ok.ok, ok.message).toBe(true);
    expect((await browser.observe({ screenshot: false })).textExcerpt).toContain('$19 per month');

    for (const url of ['http://10.1.2.3/', 'http://169.254.169.254/latest/meta-data/', 'http://192.168.0.1/admin']) {
      const res = await browser.navigate(url);
      expect(res.ok, `${url}: ${res.message}`).toBe(false);
      await expect(research.fetchPage(url), url).rejects.toThrow(/private|cannot be opened/i);
    }
    expect(browser.status().url).toBe(h.sites.business.url('/pricing'));
    expect((await research.fetchPage(h.sites.business.url('/faq'))).text).toContain('never need to download an app');
  });

  it('answers through the real brain: scripted text, a retried failure, and recorded unscripted defaults', async () => {
    await h.api.put('/api/providers/anthropic/key', { apiKey: 'sk-harness-key-000000' });
    const { brain } = h.deps;
    const before = h.llm.calls.length;

    h.llm.fail('text', 'overloaded', 'scripted overload');
    h.llm.text('greeting', { text: 'Hello from the script' });
    const res = await brain.call({ role: 'fast' }, { system: 'test', parts: [{ type: 'text', text: 'hi' }] });
    expect(res).toMatchObject({ text: 'Hello from the script', provider: 'anthropic', model: 'claude-haiku-5-5' });
    expect(res.usage.costUsd).toBeGreaterThan(0);
    expect(h.llm.calls.slice(before).map((c) => c.handler)).toEqual(['fail:overloaded', 'greeting']);

    h.llm.fail('text', 'invalid_request', 'scripted bad request');
    await expect(brain.call({ role: 'fast' }, { system: 'test', parts: [{ type: 'text', text: 'again' }] })).rejects.toBeInstanceOf(LlmError);

    const unscripted = h.llm.unscripted.length;
    const json = await brain.json({ role: 'fast' }, { system: 'reflect', parts: [{ type: 'text', text: 'x' }] }, z.object({ memories: z.array(z.unknown()) }));
    expect(json).toEqual({ memories: [] });
    expect(h.llm.unscripted.length).toBe(unscripted + 1);
    expect(h.llm.pending).toEqual([]);
  }, 60_000);

  it('restart() on a wiped data directory keeps the database, the owner session and the browser sign-ins', async () => {
    const campaign = await h.api.post<Campaign>('/api/campaigns', { name: 'Survives restarts', status: 'draft' });

    // Sign in to the third-party site in the agent's browser, then back the login state up (as after every run).
    h.sites.social.site.state.users.set('owner@larkspur.example', { name: 'Larkspur', email: 'owner@larkspur.example', password: 'fixture-pass-1', createdAt: new Date().toISOString() });
    const { browser } = h.deps;
    expect((await browser.navigate(h.sites.social.url('/login'))).ok).toBe(true);
    const snap = await browser.observe({ screenshot: false });
    const index = (re: RegExp) => snap.elements.find((e) => re.test(`${e.tag} ${e.name} ${e.attrs.type ?? ''}`))!.index;
    expect((await browser.type({ index: index(/input Email/), text: 'owner@larkspur.example' })).ok).toBe(true);
    expect((await browser.type({ index: index(/input Password/), text: 'fixture-pass-1', enter: true })).ok).toBe(true);
    await h.waitFor(() => browser.status().url === h.sites.social.url('/home'), { message: 'the fixture login' });
    await browser.saveState();

    await h.restart({ wipeDataDir: true });

    expect(await h.api.get<Campaign>(`/api/campaigns/${campaign.id}`)).toMatchObject({ name: 'Survives restarts' });
    expect(h.logs.filter((l) => l.includes('First-run setup code:'))).toHaveLength(1);
    const restored = h.deps.browser;
    expect((await restored.navigate(h.sites.social.url('/home'))).ok).toBe(true);
    expect(restored.status().url).toBe(h.sites.social.url('/home'));
    expect((await restored.observe({ screenshot: false })).textExcerpt).toContain('Welcome, Larkspur');
  }, 120_000);
});
