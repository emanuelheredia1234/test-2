import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Campaign, ProviderStatus } from '../../shared/types';
import { CHROMIUM_AVAILABLE, startE2E, type E2E } from './harness';
import { RequestView, ScriptedProvider, type RecordedCall } from './scripted-provider';
import { addTask, expectQuiet, expectScriptClean, firstRun, isRun, onboard, waitResting, waitRunEnded } from './si-story';

/**
 * Model failures through the REAL router (brain: retries with backoff, provider fallback, budget, usage rows) and the
 * real loop and supervisor: the scripted vendors throw LlmError kinds and the test asserts what the run and the task do
 * in each case, and that nothing is retried in a tight loop. Vendors: a scripted Anthropic (first choice for every
 * role) and a scripted OpenAI (the fallback).
 */

const FINISH = [{ name: 'finish', args: { status: 'done', summary: 'Done after the model recovered.' } }];

/** Milliseconds between consecutive recorded requests. */
function gaps(calls: RecordedCall[]): number[] {
  return calls.slice(1).map((c, i) => c.at - calls[i]!.at);
}

describe.skipIf(!CHROMIUM_AVAILABLE)('model failures through the real router', () => {
  let h: E2E;
  let campaign: Campaign;
  const openai = new ScriptedProvider({ provider: 'openai' });
  const callsFor = (p: ScriptedProvider, title: string) => p.calls.filter((c) => isRun('task', title)(new RequestView(c.req)));

  beforeAll(async () => {
    h = await startE2E({ extraProviders: [openai] });
    await firstRun(h);
    campaign = await onboard(h);
    await h.api.put('/api/providers/openai/key', { apiKey: 'sk-openai-e2e-key' });
  }, 180_000);

  afterAll(async () => {
    await h?.stop();
  }, 120_000);

  it('1. a rate limit is retried once after a backoff, then the run goes on', async () => {
    const title = 'Failure A: rate limited once';
    h.llm.fail('tools', 'rate_limit', '429 Too Many Requests', { match: isRun('task', title), status: 429 });
    h.llm.step('A: finish', FINISH, { match: isRun('task', title) });
    const task = await addTask(h, campaign, title, 'Any small task.');
    const { task: done, run } = await waitRunEnded(h, task.id);
    expect(done.status).toBe('done');
    expect(run).toMatchObject({ status: 'completed', provider: 'anthropic', steps: 1 });
    const calls = callsFor(h.llm, title);
    expect(calls.map((c) => c.handler)).toEqual(['fail:rate_limit', 'A: finish']);
    expect(gaps(calls)[0]).toBeGreaterThanOrEqual(750);
    const usage = await h.deps.db.query<{ provider: string }>('SELECT provider FROM usage WHERE run_id = $1', [run.id]);
    expect(usage.map((u) => u.provider)).toEqual(['anthropic']);
  });

  it('2. an authentication failure falls back to the second configured provider', async () => {
    const title = 'Failure B: bad Anthropic key';
    h.llm.fail('tools', 'auth', 'invalid x-api-key', { match: isRun('task', title), status: 401 });
    openai.step('B: finish on OpenAI', FINISH, { match: isRun('task', title) });
    const task = await addTask(h, campaign, title, 'Any small task.');
    const { task: done, run } = await waitRunEnded(h, task.id);
    expect(done.status).toBe('done');
    expect(run).toMatchObject({ status: 'completed', provider: 'openai', model: 'scripted-agent' });
    expect(callsFor(h.llm, title).map((c) => c.handler)).toEqual(['fail:auth']);
    expect(callsFor(openai, title).map((c) => c.handler)).toEqual(['B: finish on OpenAI']);
    const providers = await h.api.get<ProviderStatus[]>('/api/providers');
    expect(providers.find((p) => p.id === 'anthropic')?.lastError).toContain('invalid x-api-key');
    const usage = await h.deps.db.query<{ provider: string; model: string }>('SELECT provider, model FROM usage WHERE run_id = $1', [run.id]);
    expect(usage).toEqual([{ provider: 'openai', model: 'scripted-agent' }]);
  });

  it('3. two refusals in a row end the run as failed; the task is retried later with a lower priority', async () => {
    const title = 'Failure C: refused';
    h.llm.step('C: refusal 1', { text: 'I cannot help with that.', stop: 'refusal' }, { match: isRun('task', title) });
    h.llm.step(
      'C: refusal 2',
      (v) => {
        expect(v.previousResult('system')).toContain("stopped by the model provider's safety system");
        return { text: 'I still cannot help with that.', stop: 'refusal' };
      },
      { match: isRun('task', title) },
    );
    const task = await addTask(h, campaign, title, 'Any small task.', 90);
    const before = Date.now();
    const { task: after, run } = await waitRunEnded(h, task.id);
    expect(run).toMatchObject({ status: 'failed', steps: 2, error: 'refused' });
    expect(run.summary).toContain('declined to continue twice');
    expect(after).toMatchObject({ status: 'todo', priority: 80, attempts: 1 });
    expect(after.result).toMatch(/^Attempt 1 failed: The model declined/);
    expect(Date.parse(after.notBefore!) - before).toBeGreaterThan(29 * 60_000);
    expect(callsFor(h.llm, title)).toHaveLength(2);
    expect(callsFor(openai, title)).toHaveLength(0);
  });

  it('4. a context-length error is not retried and not sent to another provider; the task waits 10 minutes', async () => {
    const title = 'Failure D: prompt too long';
    h.llm.fail('tools', 'context_length', 'prompt is too long: 212000 tokens > 200000 maximum', { match: isRun('task', title), status: 400 });
    const task = await addTask(h, campaign, title, 'Any small task.');
    const before = Date.now();
    const { task: after, run } = await waitRunEnded(h, task.id);
    expect(run).toMatchObject({ status: 'failed', steps: 0 });
    expect(run.error).toContain('prompt is too long');
    expect(after).toMatchObject({ status: 'todo', attempts: 1 });
    expect(Date.parse(after.notBefore!) - before).toBeGreaterThan(9 * 60_000);
    expect(callsFor(h.llm, title)).toHaveLength(1);
    expect(callsFor(openai, title)).toHaveLength(0);
  });

  it('5. network errors are retried with growing waits, then the router falls back to the next provider', async () => {
    const title = 'Failure E: network down';
    h.llm.fail('tools', 'network', 'ECONNRESET', { match: isRun('task', title), times: 4 });
    openai.step('E: finish on OpenAI', FINISH, { match: isRun('task', title) });
    const task = await addTask(h, campaign, title, 'Any small task.');
    const { task: done, run } = await waitRunEnded(h, task.id, { timeout: 120_000 });
    expect(done.status).toBe('done');
    expect(run).toMatchObject({ status: 'completed', provider: 'openai' });
    const calls = callsFor(h.llm, title);
    expect(calls.map((c) => c.handler)).toEqual(['fail:network', 'fail:network', 'fail:network', 'fail:network']);
    // Backoff 1 s, 4 s, 10 s (each ±20 %): never a tight loop.
    const [g1, g2, g3] = gaps(calls);
    expect(g1).toBeGreaterThanOrEqual(750);
    expect(g2).toBeGreaterThanOrEqual(3_150);
    expect(g3).toBeGreaterThanOrEqual(7_950);
    expect(callsFor(openai, title)).toHaveLength(1);
  }, 120_000);

  it('6. afterwards the failed tasks wait for their retry time: the agent is quiet and healthy', async () => {
    const resting = await waitResting(h);
    expect(resting.lastError).toBeNull();
    const openaiBefore = openai.calls.length;
    await expectQuiet(h, 4_000, () => h.api.post('/api/agent/wake'));
    expect(openai.calls.length).toBe(openaiBefore);
    expectScriptClean(h);
    expect(openai.unscripted).toEqual([]);
    expect(openai.pending).toEqual([]);
  });
});
