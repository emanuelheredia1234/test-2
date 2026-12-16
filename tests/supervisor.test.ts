import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent, AgentStatus, Campaign, Run, RunStatus } from '../shared/types';
import type { runLoop } from '../server/agent/loop';
import { SEED_PLAYBOOK, seedPlaybook } from '../server/agent/seed';
import { createSupervisor, type SupervisorTiming } from '../server/agent/supervisor';
import type { LoopOptions, LoopResult, Supervisor } from '../server/agent/types';
import { CHAT_GROUPS, LEARN_GROUPS, ONBOARD_GROUPS, REVIEW_GROUPS } from '../server/agent/cycles/env';
import { createTestDeps, type TestDeps } from './fakes';

// ───────────────────────────────────────────── harness (fake loop, controllable clock)

const HOUR = 3_600_000;
type ScriptResult = Partial<LoopResult> & { steps?: number };
type Script = (opts: LoopOptions, run: Run) => Promise<ScriptResult> | ScriptResult;
const STATUS: Record<LoopResult['outcome'], RunStatus> = { done: 'completed', failed: 'failed', blocked: 'blocked', stopped: 'stopped', out_of_steps: 'failed', budget: 'stopped', error: 'failed' };

let deps: TestDeps;
let sup: Supervisor;
let clock = Date.now();
let calls: LoopOptions[] = [];
let scripts: Partial<Record<LoopOptions['kind'], Script>> = {};
let events: AgentEvent[] = [];

/** Stands in for runLoop: records the options, persists a run with `steps` steps and marks owner messages seen like the real loop. */
const fakeLoop: typeof runLoop = async (d, opts) => {
  calls.push(opts);
  const run = await d.repos.runs.create({ campaignId: opts.campaign.id, taskId: opts.task?.id ?? null, kind: opts.kind, title: opts.title });
  await d.bus.emit({ type: 'run.started', campaignId: opts.campaign.id, runId: run.id, title: opts.title, data: { run } });
  const script: Script = scripts[opts.kind] ?? (() => ({}));
  const r = await script(opts, run);
  const steps = r.steps ?? 1;
  for (let i = 1; i <= steps; i++) {
    await d.repos.runs.addStep({ runId: run.id, index: i, note: `step ${i}`, actions: [{ tool: 'update_plan', args: {}, ok: true, result: 'ok' }] });
  }
  if (steps > 0) {
    const unseen = (await d.repos.messages.unseenByAgent()).filter((m) => m.campaignId === null || m.campaignId === opts.campaign.id);
    await d.repos.messages.markSeen(unseen.map((m) => m.id));
  }
  const outcome = r.outcome ?? 'done';
  const final = await d.repos.runs.update(run.id, { status: STATUS[outcome], steps, summary: r.summary ?? 'did it', endedAt: new Date() });
  return { run: final!, outcome, summary: r.summary ?? 'did it', ...(r.helpRequestId ? { helpRequestId: r.helpRequestId } : {}) };
};

async function setup(opts: { enabled?: boolean; timing?: Partial<SupervisorTiming> } = {}): Promise<void> {
  deps = await createTestDeps();
  calls = [];
  scripts = {};
  events = [];
  clock = Date.now();
  deps.bus.subscribe((e) => events.push(e));
  await deps.settings.update({ idleSeconds: 0 });
  if (opts.enabled !== false) await deps.repos.kv.set('agent', { enabled: true });
  sup = createSupervisor(deps, { runLoop: fakeLoop, now: () => new Date(clock), timing: opts.timing });
  deps.supervisor = sup;
}

afterEach(async () => {
  await sup?.shutdown();
  await deps?.close();
});

async function until<T>(fn: () => Promise<T> | T, label: string, ms = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const phase = (p: AgentStatus['phase']) => until(async () => {
  const s = await sup.status();
  return s.phase === p ? s : null;
}, `phase ${p}`);

const untilAborted = (signal: AbortSignal) => new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true })));

/** An onboarded campaign with nothing due: reviewed and studied "now", one task scheduled in two hours. */
async function quietCampaign(name = 'Acme Invoices'): Promise<Campaign> {
  const c = await deps.repos.campaigns.create({ name, status: 'active', goal: 'book a demo', ctaUrl: 'https://acme.test/book' });
  await deps.repos.tasks.create({ campaignId: c.id, title: 'Later task', notBefore: new Date(Date.now() + 2 * HOUR) });
  return (await deps.repos.campaigns.update(c.id, { onboardedAt: new Date(clock), lastReviewAt: new Date(clock), lastLearnAt: new Date(clock), strategy: 'Focus on LinkedIn.' }))!;
}

async function onboarded(id: string): Promise<Campaign | null> {
  const c = await deps.repos.campaigns.get(id);
  return c?.onboardedAt ? c : null;
}

// ───────────────────────────────────────────── phases

/** The dashboard's label of each phase (web/src/lib/agentView.ts); the detail is shown right after it. */
const PHASE_LABEL: Record<AgentStatus['phase'], string> = {
  working: 'Working', starting: 'Starting up', idle: 'Between tasks', waiting_human: 'Waiting for you', budget_exhausted: 'Budget reached',
  no_provider: 'Needs an AI key', no_campaign: 'Nothing to sell yet', stopped: 'Switched off', error: 'Having trouble',
};
/** The detail reads as the next sentence after the label: it does not start by saying the phase again. */
function expectReadsAfterLabel(s: AgentStatus): void {
  const first = s.detail.toLowerCase();
  expect(s.detail.trim(), s.phase).not.toBe('');
  expect(first.startsWith(PHASE_LABEL[s.phase].toLowerCase()), `${s.phase}: "${s.detail}"`).toBe(false);
  for (const echo of ['switched off', 'starting', 'working on', 'waiting for you', 'no ai provider', 'no active campaign', 'between tasks']) {
    expect(first.startsWith(echo), `${s.phase}: "${s.detail}"`).toBe(false);
  }
}

describe('phase decisions', () => {
  it('stays stopped while switched off, then works once enabled', async () => {
    await setup({ enabled: false });
    sup.start();
    const s = await phase('stopped');
    expect(s.enabled).toBe(false);
    expectReadsAfterLabel(s);
    const after = await sup.enable();
    expect(after.enabled).toBe(true);
    expectReadsAfterLabel(after);
    expect(await deps.repos.kv.get('agent')).toEqual({ enabled: true });
    expectReadsAfterLabel(await phase('no_campaign'));
    expect(calls).toHaveLength(0);
  });

  it('reports no_provider and re-checks on wake', async () => {
    await setup();
    deps.brain.providerList = [];
    sup.start();
    const s = await phase('no_provider');
    expectReadsAfterLabel(s);
    expect(Date.parse(s.nextWakeAt!)).toBe(clock + 60_000);
    deps.brain.providerList = ['anthropic'];
    sup.wake();
    await phase('no_campaign');
  });

  it('sleeps until the next UTC day when the budget is used up and resumes on a settings change', async () => {
    await setup();
    clock = Date.parse('2026-12-15T22:30:00Z');
    deps.brain.spent = 12;
    sup.start();
    const s = await phase('budget_exhausted');
    expect(s.nextWakeAt).toBe('2026-12-16T00:00:00.000Z');
    expect(s.spentTodayUsd).toBe(12);
    expectReadsAfterLabel(s);
    await deps.settings.update({ dailyBudgetUsd: 50 });
    await phase('no_campaign');
  });

  it('is idle until the earliest scheduled work', async () => {
    await setup();
    const c = await quietCampaign();
    const later = (await deps.repos.tasks.list({ campaignId: c.id }))[0]!;
    sup.start();
    const s = await phase('idle');
    expect(s.nextWakeAt).toBe(later.notBefore);
    expect(s.detail).toContain('scheduled task');
    expectReadsAfterLabel(s);
    expect(calls).toHaveLength(0);
  });

  it('plans once when the backlog is empty, then waits for the owner on blocked work', async () => {
    await setup();
    const c = await quietCampaign();
    const later = (await deps.repos.tasks.list({ campaignId: c.id }))[0]!;
    const help = await deps.repos.help.create({ campaignId: c.id, taskId: later.id, kind: 'login', title: 'Sign in to LinkedIn' });
    await deps.repos.tasks.update(later.id, { status: 'blocked', helpRequestId: help.id, notBefore: null });
    sup.start();
    const s = await phase('waiting_human');
    expect(s.openHelp).toBe(1);
    expect(s.detail).toMatch(/^1 task needs your answer or approval\./);
    expectReadsAfterLabel(s);
    expect(calls.map((o) => o.title)).toEqual([`Plan the next tasks: ${c.name}`]);
    expect(calls[0]!.maxSteps).toBeLessThan(20);
    expect(calls[0]!.objective).toContain('add_task');
    // Planning is limited to once per hour: an hour later it plans again.
    clock += HOUR + 1000;
    sup.wake();
    await until(() => calls.length === 2, 'second planning run');
    await phase('waiting_human');
  });

  it('survives a throwing cycle and clears the error once a cycle succeeds', async () => {
    await setup();
    const real = deps.brain.providers.bind(deps.brain);
    let failures = 1;
    deps.brain.providers = async () => {
      if (failures-- > 0) throw new Error('database hiccup');
      return real();
    };
    sup.start();
    const s = await phase('error');
    expect(s.lastError).toBe('database hiccup');
    expectReadsAfterLabel(s);
    await until(() => events.some((e) => e.type === 'log' && e.level === 'error' && e.title.includes('database hiccup')), 'the error log event');
    sup.wake();
    const ok = await phase('no_campaign');
    expect(ok.lastError).toBeNull();
  });

  it('emits agent.status events on changes', async () => {
    await setup();
    sup.start();
    await phase('no_campaign');
    const phases = () => events.filter((e) => e.type === 'agent.status').map((e) => (e.data as unknown as AgentStatus).phase);
    // Status events are published after the phase changes, so wait for them instead of reading at once.
    await until(() => phases().includes('no_campaign'), 'the no_campaign status event');
    expect(phases()).toContain('starting');
    for (const e of events.filter((x) => x.type === 'agent.status')) expectReadsAfterLabel(e.data as unknown as AgentStatus);
  });
});

// ───────────────────────────────────────────── start-up

describe('start-up', () => {
  it('recovers interrupted runs and tasks', async () => {
    await setup({ enabled: false });
    const c = await deps.repos.campaigns.create({ name: 'Acme', status: 'active' });
    const task = await deps.repos.tasks.create({ campaignId: c.id, title: 'Half done', status: 'in_progress' });
    const run = await deps.repos.runs.create({ campaignId: c.id, taskId: task.id, kind: 'task', title: 'Half done' });
    sup.start();
    await phase('stopped');
    expect((await deps.repos.runs.get(run.id))!.status).toBe('interrupted');
    expect((await deps.repos.tasks.get(task.id))!.status).toBe('todo');
    expect(events.some((e) => e.type === 'log' && e.title.startsWith('Recovered after a restart'))).toBe(true);
  });

  it('seeds the playbook once', async () => {
    await setup({ enabled: false });
    sup.start();
    await phase('stopped');
    const seeded = await deps.repos.memories.list({ campaignId: null, kinds: ['playbook'] });
    expect(seeded).toHaveLength(SEED_PLAYBOOK.length);
    expect(SEED_PLAYBOOK.length).toBeGreaterThanOrEqual(14);
    for (const m of seeded) {
      expect(m.createdBy).toBe('seed');
      expect(m.importance).toBeGreaterThanOrEqual(4);
      expect(m.source).toBeTruthy();
      const words = m.content.split(/\s+/).filter(Boolean).length;
      expect(words).toBeGreaterThanOrEqual(90);
      expect(words).toBeLessThanOrEqual(180);
    }
    await sup.shutdown();
    sup = createSupervisor(deps, { runLoop: fakeLoop, now: () => new Date(clock) });
    sup.start();
    await phase('stopped');
    expect(await seedPlaybook(deps)).toBe(0);
    expect(await deps.repos.memories.count({ createdBy: 'seed' })).toBe(SEED_PLAYBOOK.length);
  });
});

// ───────────────────────────────────────────── onboarding

describe('onboarding', () => {
  it('builds and stores the brief, runs the onboarding objective and sets onboardedAt', async () => {
    await setup();
    const base = deps.ingest.buildBrief.bind(deps.ingest);
    deps.ingest.buildBrief = async (meta, campaign, opts) => ({ ...(await base(meta, campaign, opts)), unknowns: ['What does the Pro plan cost?'] });
    scripts.onboard = async (opts) => {
      await deps.repos.campaigns.update(opts.campaign.id, { strategy: 'Win dentists through a free audit, LinkedIn first.' });
      await deps.repos.tasks.create({ campaignId: opts.campaign.id, title: 'Publish the audit landing page', priority: 80 });
      await deps.repos.tasks.create({ campaignId: opts.campaign.id, title: 'Answer dentists on LinkedIn', priority: 60 });
      return { outcome: 'done', summary: 'Strategy and two tasks ready.' };
    };
    const c = await deps.repos.campaigns.create({ name: 'Acme Invoices', status: 'active', goal: 'book a demo' });
    sup.start();
    const done = await until(() => onboarded(c.id), 'onboardedAt');
    expect(done.brief?.name).toBe('Acme Invoices');
    expect(done.strategy).toContain('dentists');
    const onboard = calls.find((o) => o.kind === 'onboard')!;
    expect(onboard.maxSteps).toBe(25);
    expect(onboard.toolGroups).toEqual(ONBOARD_GROUPS);
    expect(onboard.campaign.brief).not.toBeNull();
    for (const word of ['What does the Pro plan cost?', 'update_strategy', 'add_task', 'message_owner', 'save_landing_page', 'create_tracked_link']) {
      expect(onboard.objective).toContain(word);
    }
    const all = await deps.repos.tasks.list({ campaignId: c.id });
    expect(all.filter((t) => t.createdBy === 'system')).toHaveLength(0);
  });

  it('adds the default tasks when the onboarding run created none', async () => {
    await setup();
    scripts.task = () => ({ outcome: 'blocked', summary: 'parked' });
    const c = await deps.repos.campaigns.create({ name: 'Acme', status: 'active' });
    sup.start();
    await until(() => onboarded(c.id), 'onboardedAt');
    const titles = (await deps.repos.tasks.list({ campaignId: c.id })).filter((t) => t.createdBy === 'system').map((t) => t.title);
    expect(titles).toContain('Write the go-to-market strategy');
    expect(titles).toContain('Publish a landing page with a lead form');
    expect(titles.length).toBeGreaterThanOrEqual(5);
  });

  it('retries a failing brief with backoff and falls back after three failures', async () => {
    await setup();
    let attempts = 0;
    deps.ingest.buildBrief = async () => {
      attempts++;
      throw new Error('model unavailable');
    };
    scripts.task = () => ({ outcome: 'blocked', summary: 'parked' });
    const c = await deps.repos.campaigns.create({ name: 'Acme', status: 'active', notes: 'Bookkeeping for florists.' });
    sup.start();
    let s = await phase('idle');
    expect(attempts).toBe(1);
    expect(Date.parse(s.nextWakeAt!)).toBe(clock + 5 * 60_000);
    expect(events.some((e) => e.title.includes('failed (attempt 1 of 3)'))).toBe(true);

    clock += 5 * 60_000;
    sup.wake();
    s = await until(async () => (attempts === 2 ? sup.status() : null), 'second attempt');
    await until(async () => (await sup.status()).nextWakeAt === new Date(clock + 15 * 60_000).toISOString(), 'second backoff');

    clock += 15 * 60_000;
    sup.wake();
    const done = await until(() => onboarded(c.id), 'fallback');
    expect(attempts).toBe(3);
    expect(done.brief?.description).toBe('Bookkeeping for florists.');
    expect(done.brief?.unknowns[0]).toContain('model unavailable');
    expect(calls.some((o) => o.kind === 'onboard')).toBe(false);
    expect((await deps.repos.tasks.list({ campaignId: c.id })).length).toBeGreaterThanOrEqual(5);
    await until(
      async () => (await deps.repos.messages.list({ campaignId: c.id })).some((m) => m.role === 'agent' && m.content.includes('could not finish onboarding')),
      'the onboarding message to the owner',
    );
  });
});

// ───────────────────────────────────────────── chat, review, learning

describe('owner chat', () => {
  it('answers an owner message with a chat run', async () => {
    await setup();
    const c = await quietCampaign();
    sup.start();
    await phase('idle');
    const message = await deps.repos.messages.add({ campaignId: c.id, role: 'owner', content: 'Please focus on dentists in Ohio.' });
    sup.onOwnerMessage(message);
    await until(() => calls.find((o) => o.kind === 'chat'), 'chat run');
    const chat = calls.find((o) => o.kind === 'chat')!;
    expect(chat.maxSteps).toBe(10);
    expect(chat.toolGroups).toEqual(CHAT_GROUPS);
    expect(chat.objective).toContain('owner (NEW): Please focus on dentists in Ohio.');
    await until(async () => (await deps.repos.messages.unseenByAgent()).length === 0, 'message seen');
    await phase('idle');
  });

  it('gives up on a message after three failed chat runs and tells the owner', async () => {
    await setup();
    const c = await quietCampaign();
    scripts.chat = () => ({ outcome: 'error', summary: 'provider overloaded', steps: 0 });
    await deps.repos.messages.add({ campaignId: c.id, role: 'owner', content: 'How is it going?' });
    sup.start();
    await until(() => calls.filter((o) => o.kind === 'chat').length === 1, 'first chat');
    await phase('idle');
    clock += 2 * 60_000;
    sup.wake();
    await until(() => calls.filter((o) => o.kind === 'chat').length === 2, 'second chat');
    await phase('idle');
    clock += 4 * 60_000;
    sup.wake();
    await until(async () => (await deps.repos.messages.unseenByAgent()).length === 0, 'given up');
    expect(calls.filter((o) => o.kind === 'chat')).toHaveLength(3);
    const reply = (await deps.repos.messages.list({ campaignId: c.id })).at(-1)!;
    expect(reply.role).toBe('agent');
    expect(reply.content).toContain('provider overloaded');
  });
});

describe('review and learning', () => {
  it('runs a due review, then a due learning sprint, and records both', async () => {
    await setup();
    const c = await deps.repos.campaigns.create({ name: 'Acme', status: 'active' });
    await deps.repos.campaigns.update(c.id, { onboardedAt: new Date(clock - 25 * HOUR), strategy: 'LinkedIn first.' });
    const finished = await deps.repos.tasks.create({ campaignId: c.id, title: 'Post the audit offer on LinkedIn' });
    await deps.repos.tasks.update(finished.id, { status: 'done', result: '3 posts, 41 clicks, 2 leads', finishedAt: new Date(clock - HOUR) });
    await deps.repos.tasks.create({ campaignId: c.id, title: 'Later task', notBefore: new Date(Date.now() + 2 * HOUR) });
    sup.start();
    const after = await until(async () => {
      const x = await deps.repos.campaigns.get(c.id);
      return x?.lastReviewAt && x.lastLearnAt ? x : null;
    }, 'review and learning recorded');
    expect(Date.parse(after.lastReviewAt!)).toBe(clock);
    expect(Date.parse(after.lastLearnAt!)).toBe(clock);
    expect(calls.map((o) => o.kind).slice(0, 2)).toEqual(['review', 'learn']);
    const [review, learn] = calls;
    expect(review!.toolGroups).toEqual(REVIEW_GROUPS);
    expect(review!.maxSteps).toBe(20);
    for (const word of ['3 posts, 41 clicks, 2 leads', 'update_strategy', 'save_memory', 'message_owner', 'Last 7 days']) expect(review!.objective).toContain(word);
    expect(learn!.toolGroups).toEqual(LEARN_GROUPS);
    expect(learn!.maxSteps).toBe(20);
    for (const word of ['Hormozi', 'Cialdini', 'kind playbook', 'web_search', 'watch_youtube', 'deep_research']) expect(learn!.objective).toContain(word);
    await phase('idle');
  });

  it('skips the review when nothing happened and learning when it is switched off', async () => {
    await setup();
    await deps.settings.update({ learning: { enabled: false } });
    const c = await deps.repos.campaigns.create({ name: 'Acme', status: 'active' });
    await deps.repos.campaigns.update(c.id, { onboardedAt: new Date(clock - 48 * HOUR) });
    await deps.repos.tasks.create({ campaignId: c.id, title: 'Later task', notBefore: new Date(Date.now() + 2 * HOUR) });
    sup.start();
    await phase('idle');
    expect(calls).toHaveLength(0);
    expect((await deps.repos.campaigns.get(c.id))!.lastReviewAt).toBeNull();
  });
});

// ───────────────────────────────────────────── switching off

describe('enable / disable', () => {
  it('disable aborts the current run, persists the switch and stops', async () => {
    await setup();
    const c = await quietCampaign();
    const task = await deps.repos.tasks.create({ campaignId: c.id, title: 'Write the landing page', priority: 90 });
    scripts.task = async (opts) => {
      await untilAborted(opts.signal);
      return { outcome: 'stopped', summary: 'Stopped before finishing.' };
    };
    sup.start();
    const working = await until(async () => {
      const s = await sup.status();
      return s.phase === 'working' && s.currentRun ? s : null;
    }, 'working');
    expect(working.currentTask?.id).toBe(task.id);
    const off = await sup.disable();
    expect(off.enabled).toBe(false);
    expect(await deps.repos.kv.get('agent')).toEqual({ enabled: false });
    await until(async () => (await deps.repos.tasks.get(task.id))?.status === 'todo', 'task back in the queue');
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(String(calls[0]!.signal.reason)).toContain('switched the agent off');
    expect((await deps.repos.tasks.get(task.id))!.notBefore).toBeNull();
    await until(async () => {
      const s = await sup.status();
      return s.phase === 'stopped' && s.currentRun === null;
    }, 'stopped without a run');
  });
});
