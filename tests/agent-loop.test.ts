import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, Campaign } from '../shared/types';
import { runLoop } from '../server/agent/loop';
import { helpWait } from '../server/agent/tools/human';
import type { LoopOptions, ToolGroup } from '../server/agent/types';
import { LlmError } from '../server/llm/types';
import { BudgetExceededError, NoProviderError } from '../server/util/errors';
import { createTestDeps, type FakePage, type TestDeps } from './fakes';

const ALL_GROUPS: ToolGroup[] = ['browser', 'research', 'memory', 'tasks', 'selling', 'files', 'accounts', 'human', 'control'];

let deps: TestDeps;
let campaign: Campaign;
let events: AgentEvent[];

beforeEach(async () => {
  deps = await createTestDeps();
  campaign = await deps.repos.campaigns.create({ name: 'Acme Invoices', status: 'active', goal: 'book a demo call', ctaUrl: 'https://acme.test/book' });
  events = [];
  deps.bus.subscribe((e) => events.push(e));
  helpWait.pollMs = 20;
  helpWait.timeoutMs = 3000;
});
afterEach(async () => {
  await deps.close();
});

function options(overrides: Partial<LoopOptions> = {}): LoopOptions {
  return {
    campaign,
    task: null,
    kind: 'task',
    title: 'Test run',
    objective: 'Find the pricing page.',
    toolGroups: ALL_GROUPS,
    maxSteps: 10,
    signal: new AbortController().signal,
    ...overrides,
  };
}

/** The volatile text of the n-th model call (0-based). */
function stepText(n: number): string {
  const part = deps.brain.calls[n]?.req.parts[0];
  return part && part.type === 'text' ? part.text : '';
}

const page = (p: FakePage): FakePage => p;

async function waitFor<T>(fn: () => Promise<T | null | undefined> | T | null | undefined, ms = 3000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('runLoop basics', () => {
  it('navigate → click → finish(done) records steps, events, cost and summary', async () => {
    deps.browser.pages['https://acme.test/'] = page({
      title: 'Acme',
      elements: [{ tag: 'a', role: 'link', name: 'Pricing', attrs: { href: 'https://acme.test/pricing' } }],
      text: 'Welcome to Acme',
    });
    deps.browser.pages['https://acme.test/pricing'] = page({ title: 'Pricing', text: 'Pro plan $49/month' });
    deps.brain
      .enqueueTool('navigate', { url: 'https://acme.test/', note: 'open the home page' })
      .enqueueTool('click', { index: 1, note: 'see pricing' })
      .enqueueTool('finish', { status: 'done', summary: 'Pricing is $49/month at https://acme.test/pricing' });

    const r = await runLoop(deps, options());

    expect(r.outcome).toBe('done');
    expect(r.summary).toContain('$49/month');
    expect(r.run.status).toBe('completed');
    expect(r.run.steps).toBe(3);
    expect(r.run.costUsd).toBeCloseTo(0.003, 6);
    expect(r.run.provider).toBe('google');
    expect(r.run.inputTokens).toBe(3000);
    expect(r.run.endedAt).not.toBeNull();

    const steps = await deps.repos.runs.steps(r.run.id);
    expect(steps.map((s) => s.note)).toEqual(['open the home page', 'see pricing', 'finish']);
    expect(steps[0]!.actions[0]).toMatchObject({ tool: 'navigate', ok: true });
    expect(steps[1]!.url).toBe('https://acme.test/pricing');
    expect(steps[0]!.costUsd).toBeCloseTo(0.001, 6);

    const types = events.map((e) => e.type);
    expect(types.filter((t) => t === 'step')).toHaveLength(3);
    expect(types[0]).toBe('run.started');
    expect(types.at(-1)).toBe('run.finished');
    const actions = events.filter((e) => e.type === 'action');
    expect(actions).toHaveLength(2);
    expect(actions[1]!.data).toMatchObject({ tool: 'click', label: 'see pricing', x: 100, y: 40 });

    // Page state and the previous result are shown; the screenshot is attached.
    expect(stepText(0)).toContain('## Browser');
    expect(deps.brain.calls[0]!.req.parts[1]).toMatchObject({ type: 'image', mime: 'image/jpeg' });
    expect(stepText(1)).toContain('Opened https://acme.test/');
    expect(stepText(1)).toContain('"Pricing"');
    expect(stepText(2)).toContain('Pro plan $49/month');
    const req = deps.brain.calls[0]!.req;
    expect(req.requireTool).toBe(true);
    expect(req.maxOutputTokens).toBe(16000);
    expect(req.cacheKey).toBe(r.run.id);
    expect(req.tools?.some((t) => t.name === 'navigate')).toBe(true);
    expect(deps.brain.calls[0]!.meta).toMatchObject({ role: 'agent', campaignId: campaign.id, runId: r.run.id });
  });

  it('reports unknown tools and invalid arguments to the model, and coerces numeric strings', async () => {
    deps.browser.pages['https://acme.test/'] = page({ title: 'Acme', elements: [{ tag: 'button', role: 'button', name: 'Menu', attrs: {} }] });
    deps.browser.url = 'https://acme.test/';
    deps.brain
      .enqueueTools([
        { name: 'teleport', args: { to: 'mars' } },
        { name: 'navigate', args: {} },
        { name: 'scroll', args: { direction: 'sideways' } },
        { name: 'click', args: { index: '1' } },
      ])
      .enqueueTool('finish', { status: 'done', summary: 'ok' });
    const r = await runLoop(deps, options());
    expect(r.outcome).toBe('done');
    const text = stepText(1);
    expect(text).toContain('Unknown tool "teleport"');
    expect(text).toContain('Invalid arguments for navigate: "url" is required');
    expect(text).toContain('"direction" must be one of "up", "down", "left", "right"');
    expect(deps.browser.actions.filter((a) => a.action === 'click')).toEqual([{ action: 'click', args: { index: 1, double: undefined } }]);
    const steps = await deps.repos.runs.steps(r.run.id);
    expect(steps[0]!.actions.map((a) => a.ok)).toEqual([false, false, false, true]);
  });

  it('ends with out_of_steps after warning on the last two steps', async () => {
    deps.brain.fallback = () => ({ toolCalls: [{ id: 'c', name: 'update_plan', args: { plan: '- [ ] read the docs\n- [ ] write the page' } }] });
    const r = await runLoop(deps, options({ maxSteps: 3, toolGroups: ['memory', 'control'] }));
    expect(r.outcome).toBe('out_of_steps');
    expect(r.run.status).toBe('failed');
    expect(r.summary).toContain('read the docs');
    expect(stepText(0)).not.toContain('steps left');
    expect(stepText(1)).toContain('Only 2 steps left');
    expect(stepText(2)).toContain('LAST step');
    expect(stepText(1)).toContain('read the docs');
  });

  it('stops when aborted', async () => {
    const ac = new AbortController();
    deps.brain.enqueueTool('list_tasks', {}).enqueue(() => {
      ac.abort();
      return { toolCalls: [{ id: 'x', name: 'list_tasks', args: {} }] };
    });
    const r = await runLoop(deps, options({ signal: ac.signal, toolGroups: ['tasks', 'control'] }));
    expect(r.outcome).toBe('stopped');
    expect(r.run.status).toBe('stopped');
    expect(deps.brain.calls).toHaveLength(2);
  });

  it('maps a budget error to budget and provider errors to error', async () => {
    deps.brain.failWith = new BudgetExceededError();
    const budget = await runLoop(deps, options());
    expect(budget.outcome).toBe('budget');
    expect(budget.run.status).toBe('stopped');

    deps.brain.failWith = new NoProviderError();
    expect((await runLoop(deps, options())).outcome).toBe('error');

    deps.brain.failWith = new LlmError('anthropic', 'auth', 'invalid x-api-key', 401);
    const auth = await runLoop(deps, options());
    expect(auth.outcome).toBe('error');
    expect(auth.run.error).toContain('invalid x-api-key');
  });

  it('runs without the browser group never touch the browser', async () => {
    deps.brain.enqueueTool('finish', { status: 'done', summary: 'nothing to do' });
    const r = await runLoop(deps, options({ toolGroups: ['memory', 'tasks', 'control'] }));
    expect(r.outcome).toBe('done');
    expect(deps.browser.running).toBe(false);
    expect(deps.brain.calls[0]!.req.parts).toHaveLength(1);
    expect(stepText(0)).not.toContain('## Browser');
    expect(deps.brain.calls[0]!.req.tools?.some((t) => t.name === 'click')).toBe(false);
  });
});

describe('runLoop safeguards', () => {
  it('detects a stuck agent: warns at 3 repeats and fails at 6', async () => {
    deps.browser.pages['https://acme.test/'] = page({ title: 'Acme', elements: [{ tag: 'button', role: 'button', name: 'Load more', attrs: {} }] });
    deps.browser.url = 'https://acme.test/';
    deps.brain.fallback = () => ({ toolCalls: [{ id: 'c', name: 'click', args: { index: 1 } }] });
    const r = await runLoop(deps, options());
    expect(r.outcome).toBe('failed');
    expect(r.summary).toMatch(/^Stuck/);
    expect(r.run.steps).toBe(6);
    expect(stepText(2)).not.toContain('same arguments');
    expect(stepText(3)).toContain('called click with the same arguments 3 times');
  });

  it('waits while the owner holds the browser and continues when it is handed back', async () => {
    deps.browser.setControl('human');
    deps.brain.enqueueTool('finish', { status: 'done', summary: 'done' });
    const pending = runLoop(deps, options());
    await new Promise((r) => setTimeout(r, 150));
    expect(deps.brain.calls).toHaveLength(0);
    deps.browser.setControl('agent');
    const r = await pending;
    expect(r.outcome).toBe('done');
    expect(deps.brain.calls).toHaveLength(1);
  });

  it('can be stopped while waiting for the owner to hand the browser back', async () => {
    deps.browser.setControl('human');
    const ac = new AbortController();
    const pending = runLoop(deps, options({ signal: ac.signal }));
    await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    expect((await pending).outcome).toBe('stopped');
  });

  it('does nothing a reply decided once the run was stopped while the model answered', async () => {
    const ac = new AbortController();
    deps.brain.enqueue(() => {
      ac.abort('disabled');
      return { toolCalls: [{ id: 'x', name: 'navigate', args: { url: 'https://acme.test/' } }] };
    });
    const r = await runLoop(deps, options({ signal: ac.signal }));
    expect(r.outcome).toBe('stopped');
    expect(deps.browser.actions.filter((a) => a.action === 'navigate')).toEqual([]);
    const steps = await deps.repos.runs.steps(r.run.id);
    expect(steps.map((s) => s.actions.map((a) => `${a.tool}:${a.ok}`))).toEqual([['navigate:false']]);
  });

  it('skips a snapshot-bound action that had to wait for the owner, whose page it may no longer match', async () => {
    deps.browser.pages['https://acme.test/'] = page({ title: 'Acme', elements: [{ tag: 'a', role: 'link', name: 'Docs', attrs: { href: 'https://acme.test/docs' } }] });
    deps.browser.url = 'https://acme.test/';
    deps.brain
      .enqueue(() => {
        // The owner takes the browser while the model is answering, and hands it back a moment later.
        deps.browser.setControl('human');
        setTimeout(() => deps.browser.setControl('agent'), 50);
        return { toolCalls: [{ id: 'c', name: 'click', args: { index: 1 } }] };
      })
      .enqueueTool('finish', { status: 'done', summary: 'ok' });
    const r = await runLoop(deps, options());
    expect(r.outcome).toBe('done');
    expect(stepText(1)).toContain('skipped: the owner used the browser while this step waited');
    expect(deps.browser.actions.filter((a) => a.action === 'click')).toEqual([]);
  });

  it('skips index-based actions after the page changed and drops calls beyond six', async () => {
    deps.browser.pages['https://acme.test/'] = page({ title: 'Acme', elements: [{ tag: 'a', role: 'link', name: 'Docs', attrs: { href: 'https://acme.test/docs' } }] });
    deps.browser.pages['https://acme.test/docs'] = page({ title: 'Docs', text: 'docs' });
    deps.browser.url = 'https://acme.test/';
    deps.brain
      .enqueueTools([
        { name: 'click', args: { index: 1 } },
        { name: 'click', args: { index: 1 } },
        { name: 'read_page', args: {} },
        { name: 'update_plan', args: { plan: 'a' } },
        { name: 'update_plan', args: { plan: 'b' } },
        { name: 'update_plan', args: { plan: 'c' } },
        { name: 'update_plan', args: { plan: 'd' } },
      ])
      .enqueueTool('finish', { status: 'done', summary: 'ok' });
    await runLoop(deps, options());
    const text = stepText(1);
    expect(text).toContain('skipped: the page changed');
    expect(text).toContain('docs');
    expect(text).toContain('these were dropped: update_plan');
    expect(deps.browser.actions.filter((a) => a.action === 'click')).toHaveLength(1);
  });

  it('reminds the model to use tools and fails on the third text-only reply', async () => {
    deps.brain.enqueueText('I think we should research first.').enqueueText('Still thinking.').enqueueText('Hmm.');
    const r = await runLoop(deps, options({ toolGroups: ['memory', 'control'] }));
    expect(r.outcome).toBe('failed');
    expect(stepText(1)).toContain('contained no tool call');
    expect(r.run.steps).toBe(3);
  });

  it('fails after two refusals in a row', async () => {
    deps.brain.enqueue({ stop: 'refusal', text: '' }, { stop: 'refusal', text: '' });
    const r = await runLoop(deps, options({ toolGroups: ['memory', 'control'] }));
    expect(r.outcome).toBe('failed');
    expect(stepText(1)).toContain('safety system');
  });

  it('does not accept finish(done) when an earlier action of the same step failed', async () => {
    deps.brain
      .enqueueTools([
        { name: 'read_memory', args: { id: 'mem_missing' } },
        { name: 'finish', args: { status: 'done', summary: 'all good' } },
      ])
      .enqueueTool('finish', { status: 'failed', summary: 'memory missing' });
    const r = await runLoop(deps, options({ toolGroups: ['memory', 'control'] }));
    expect(r.outcome).toBe('failed');
    expect(stepText(1)).toContain('Not finished: read_memory failed earlier');
  });

  it('keeps stable blocks append-only and the system prompt identical between steps', async () => {
    deps.brain
      .enqueueTool('update_plan', { plan: 'one' })
      .enqueueTool('list_tasks', {})
      .enqueueTool('add_task', { title: 'Write a landing page', description: 'Hero, benefits, lead form.' })
      .enqueueTool('finish', { status: 'done', summary: 'ok' });
    await runLoop(deps, options({ toolGroups: ['tasks', 'control'] }));
    const calls = deps.brain.calls;
    expect(calls).toHaveLength(4);
    for (let i = 1; i < calls.length; i++) {
      const prev = calls[i - 1]!.req.stable!;
      const cur = calls[i]!.req.stable!;
      expect(cur.slice(0, prev.length)).toEqual(prev);
      expect(cur.length).toBe(prev.length + 1);
      expect(calls[i]!.req.system).toBe(calls[0]!.req.system);
    }
    expect(calls[0]!.req.stable).toHaveLength(1);
    expect(calls[0]!.req.stable![0]).toContain('Find the pricing page.');
    expect(calls[2]!.req.stable![2]).toMatch(/^Step 2 — list_tasks\n- list_tasks → ok: No open tasks\./);
  });
});

describe('owner interaction', () => {
  it('injects unseen owner messages of this campaign and marks them seen', async () => {
    const other = await deps.repos.campaigns.create({ name: 'Other' });
    await deps.repos.messages.add({ campaignId: campaign.id, role: 'owner', content: 'Focus on dentists first.' });
    await deps.repos.messages.add({ campaignId: null, role: 'owner', content: 'Global note.' });
    await deps.repos.messages.add({ campaignId: other.id, role: 'owner', content: 'Not for you.' });
    deps.brain.enqueueTool('update_plan', { plan: 'dentists' }).enqueueTool('finish', { status: 'done', summary: 'ok' });
    await runLoop(deps, options({ toolGroups: ['control'] }));
    expect(stepText(0)).toContain('## Messages from the owner');
    expect(stepText(0)).toContain('Focus on dentists first.');
    expect(stepText(0)).toContain('Global note.');
    expect(stepText(0)).not.toContain('Not for you.');
    expect(stepText(1)).not.toContain('Focus on dentists first.');
    const unseen = await deps.repos.messages.unseenByAgent();
    expect(unseen.map((m) => m.content)).toEqual(['Not for you.']);
  });

  it('stores a text-only chat reply as a message to the owner', async () => {
    await deps.repos.messages.add({ campaignId: campaign.id, role: 'owner', content: 'How is it going?' });
    deps.brain.enqueueText('Good: 2 leads this week from Reddit. Next I will post in two more communities.');
    const r = await runLoop(deps, options({ kind: 'chat', toolGroups: ['memory', 'tasks', 'human', 'control'], objective: 'Owner: How is it going?' }));
    expect(r.outcome).toBe('done');
    const msgs = await deps.repos.messages.list({ campaignId: campaign.id });
    expect(msgs.at(-1)).toMatchObject({ role: 'agent', content: expect.stringContaining('2 leads this week') });
    expect(events.some((e) => e.type === 'message' && e.id > 0)).toBe(true);
    expect(deps.browser.running).toBe(false);

    // Ending a chat with finish still answers the owner, once.
    deps.brain.enqueueTool('finish', { status: 'failed', summary: 'I cannot see ad spend: no ads account is connected yet.' });
    const failed = await runLoop(deps, options({ kind: 'chat', toolGroups: ['human', 'control'], objective: 'Owner: What did the ads cost?' }));
    expect(failed.outcome).toBe('failed');
    const after = await deps.repos.messages.list({ campaignId: campaign.id });
    expect(after.filter((m) => m.role === 'agent').map((m) => m.content)).toEqual([
      expect.stringContaining('2 leads this week'),
      expect.stringContaining('no ads account is connected'),
    ]);
  });

  it('ask_owner waits for an answer and returns it', async () => {
    deps.brain
      .enqueueTool('ask_owner', { kind: 'question', title: 'Which city should I target?', detail: 'Local SEO needs a city.', wait_here: true })
      .enqueueTool('finish', { status: 'done', summary: 'ok' });
    const pending = runLoop(deps, options({ toolGroups: ['human', 'control'] }));
    const help = await waitFor(async () => (await deps.repos.help.list({ status: 'open' }))[0]);
    expect(help).toMatchObject({ kind: 'question', title: 'Which city should I target?', campaignId: campaign.id });
    await deps.repos.help.resolve(help.id, 'Berlin');
    const r = await pending;
    expect(r.outcome).toBe('done');
    expect(stepText(1)).toContain('The owner answered: "Berlin"');
    expect(events.find((e) => e.type === 'help.created')).toMatchObject({ level: 'warn' });
  });

  it('ask_owner ends the run as blocked when the wait times out', async () => {
    helpWait.timeoutMs = 150;
    deps.brain.enqueueTool('ask_owner', { kind: 'login', title: 'Sign in to LinkedIn', detail: 'Please sign in once.' });
    const r = await runLoop(deps, options());
    expect(r.outcome).toBe('blocked');
    expect(r.run.status).toBe('blocked');
    const help = await deps.repos.help.get(r.helpRequestId!);
    expect(help).toMatchObject({ status: 'open', kind: 'login' });
  });

  it('ask_owner without waiting parks the run immediately', async () => {
    deps.brain.enqueueTool('ask_owner', { kind: 'question', title: 'Can I mention the price?', detail: 'For the Reddit answer.' });
    const r = await runLoop(deps, options({ toolGroups: ['human', 'control'] }));
    expect(r.outcome).toBe('blocked');
    expect(r.helpRequestId).toMatch(/^hlp_/);
    expect(deps.brain.calls).toHaveLength(1);
    expect(r.summary).toContain('Can I mention the price?');
  });
});
