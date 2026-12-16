import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent, Campaign, Run, RunStatus, Task } from '../shared/types';
import type { runLoop } from '../server/agent/loop';
import { createSupervisor, type SupervisorTiming } from '../server/agent/supervisor';
import type { LoopOptions, LoopResult, Supervisor } from '../server/agent/types';
import { ALL_GROUPS } from '../server/agent/cycles/env';
import { createTestDeps, type TestDeps } from './fakes';

// ───────────────────────────────────────────── harness (fake loop, controllable clock)

const HOUR = 3_600_000;
const MIN = 60_000;
type ScriptResult = Partial<LoopResult> & { steps?: number };
type Script = (opts: LoopOptions, run: Run) => Promise<ScriptResult> | ScriptResult;
const STATUS: Record<LoopResult['outcome'], RunStatus> = { done: 'completed', failed: 'failed', blocked: 'blocked', stopped: 'stopped', out_of_steps: 'failed', budget: 'stopped', error: 'failed' };

let deps: TestDeps;
let sup: Supervisor;
let clock = Date.now();
let calls: LoopOptions[] = [];
let taskScript: Script = () => ({});
let events: AgentEvent[] = [];

const fakeLoop: typeof runLoop = async (d, opts) => {
  calls.push(opts);
  const run = await d.repos.runs.create({ campaignId: opts.campaign.id, taskId: opts.task?.id ?? null, kind: opts.kind, title: opts.title });
  await d.bus.emit({ type: 'run.started', campaignId: opts.campaign.id, runId: run.id, title: opts.title, data: { run } });
  const r = opts.kind === 'task' ? await taskScript(opts, run) : {};
  const steps = r.steps ?? 1;
  for (let i = 1; i <= steps; i++) {
    await d.repos.runs.addStep({ runId: run.id, index: i, note: `step ${i}`, actions: [{ tool: 'navigate', args: { url: 'https://forum.test' }, ok: true, result: 'Opened' }] });
  }
  const outcome = r.outcome ?? 'done';
  const final = await d.repos.runs.update(run.id, { status: STATUS[outcome], steps, summary: r.summary ?? 'did it', endedAt: new Date() });
  return { run: final!, outcome, summary: r.summary ?? 'did it', ...(r.helpRequestId ? { helpRequestId: r.helpRequestId } : {}) };
};

async function setup(timing?: Partial<SupervisorTiming>): Promise<void> {
  deps = await createTestDeps();
  calls = [];
  taskScript = () => ({});
  events = [];
  clock = Date.now();
  deps.bus.subscribe((e) => events.push(e));
  await deps.settings.update({ idleSeconds: 0, learning: { enabled: false } });
  await deps.repos.kv.set('agent', { enabled: true });
  sup = createSupervisor(deps, { runLoop: fakeLoop, now: () => new Date(clock), timing });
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

const untilAborted = (signal: AbortSignal) => new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true })));

/** An onboarded campaign with nothing else due, plus one task scheduled far ahead so the backlog is never empty. */
async function campaign(name = 'Acme Invoices'): Promise<Campaign> {
  const c = await deps.repos.campaigns.create({ name, status: 'active', goal: 'book a demo' });
  await deps.repos.tasks.create({ campaignId: c.id, title: `${name}: later`, notBefore: new Date(Date.now() + 5 * HOUR) });
  return (await deps.repos.campaigns.update(c.id, { onboardedAt: new Date(clock), lastReviewAt: new Date(clock), strategy: 'Forums first.' }))!;
}

/** Run one task through the supervisor and return it once its run has been mapped. */
async function runOne(script: Script, patch: Partial<Pick<Task, 'attempts' | 'priority'>> = {}): Promise<Task> {
  const c = await campaign();
  const created = await deps.repos.tasks.create({ campaignId: c.id, title: 'Answer questions on the Acme forum', description: 'Help 3 people.', priority: patch.priority ?? 50 });
  if (patch.attempts) await deps.repos.tasks.update(created.id, { attempts: patch.attempts });
  taskScript = script;
  sup.start();
  // Mapped = left in_progress after its first run (a retry goes back to todo with one more attempt).
  return until(async () => {
    const t = await deps.repos.tasks.get(created.id);
    if (!t || calls.length === 0 || t.status === 'in_progress') return null;
    return t.status !== 'todo' || t.attempts > (patch.attempts ?? 0) ? t : null;
  }, 'task mapped');
}

// ───────────────────────────────────────────── outcome mapping

describe('task outcome → task status', () => {
  it('done: records the result and runs the task with every tool group', async () => {
    await setup();
    const t = await runOne(() => ({ outcome: 'done', summary: 'Answered 3 questions: https://forum.test/t/1' }));
    expect(t.status).toBe('done');
    expect(t.result).toContain('forum.test/t/1');
    expect(t.attempts).toBe(1);
    expect(t.finishedAt).not.toBeNull();
    expect(calls[0]!.kind).toBe('task');
    expect(calls[0]!.toolGroups).toEqual(ALL_GROUPS);
    expect(calls[0]!.maxSteps).toBe((await deps.settings.get()).maxStepsPerTask);
    expect(events.some((e) => e.type === 'task.updated' && e.title.startsWith('Working on:'))).toBe(true);
    expect(events.some((e) => e.type === 'task.updated' && e.title.startsWith('Done:'))).toBe(true);
  });

  it('blocked: parks the task on its help request', async () => {
    await setup();
    const t = await runOne(async (opts, run) => {
      const help = await deps.repos.help.create({ campaignId: opts.campaign.id, runId: run.id, taskId: opts.task!.id, kind: 'login', title: 'Sign in to the forum' });
      return { outcome: 'blocked', summary: 'Waiting for the owner: Sign in to the forum', helpRequestId: help.id };
    });
    expect(t.status).toBe('blocked');
    expect(t.helpRequestId).toBeTruthy();
    expect(t.blockedReason).toContain('Sign in');
  });

  it('blocked without a request: asks the owner on the run\'s behalf', async () => {
    await setup();
    const t = await runOne(() => ({ outcome: 'blocked', summary: 'Need to know which forum account to use.' }));
    expect(t.status).toBe('blocked');
    const help = await deps.repos.help.get(t.helpRequestId!);
    expect(help).toMatchObject({ status: 'open', kind: 'question', taskId: t.id });
    expect(help!.detail).toContain('which forum account');
    expect(events.some((e) => e.type === 'help.created' && e.level === 'warn')).toBe(true);
  });

  it('failed: back to todo with lower priority, 30 minutes later', async () => {
    await setup();
    const t = await runOne(() => ({ outcome: 'failed', summary: 'The forum rejected the post.' }));
    expect(t.status).toBe('todo');
    expect(t.priority).toBe(40);
    expect(Date.parse(t.notBefore!)).toBe(clock + 30 * MIN);
    expect(t.result).toContain('Attempt 1 failed');
  });

  it('failed after the owner declined a request the run waited for: cancelled, not retried', async () => {
    await setup();
    const t = await runOne(async (opts, run) => {
      const help = await deps.repos.help.create({ campaignId: opts.campaign.id, runId: run.id, taskId: opts.task!.id, kind: 'login', title: 'Sign in to the forum' });
      await deps.repos.help.dismiss(help.id);
      return { outcome: 'failed', summary: 'The owner declined to sign in, so nothing was posted.' };
    });
    expect(t.status).toBe('cancelled');
    expect(t.result).toContain('The owner declined: Sign in to the forum');
    expect(t.finishedAt).not.toBeNull();
    expect(events.some((e) => e.type === 'task.updated' && e.title.startsWith('Cancelled:'))).toBe(true);
  });

  it('out_of_steps on the third attempt: failed for good', async () => {
    await setup();
    const t = await runOne(() => ({ outcome: 'out_of_steps', summary: 'Used all steps.' }), { attempts: 2 });
    expect(t.status).toBe('failed');
    expect(t.attempts).toBe(3);
    expect(t.finishedAt).not.toBeNull();
  });

  it('"start the next task now" runs a task that is waiting out its retry delay', async () => {
    await setup();
    const t = await runOne(() => ({ outcome: 'error', summary: 'Ended by an error: the browser was not running' }));
    expect(Date.parse(t.notBefore!)).toBeGreaterThan(Date.now());
    const runsBefore = calls.length;
    taskScript = () => ({ outcome: 'done', summary: 'Posted the answers.' });
    await sup.runNow!();
    const done = await until(async () => {
      const x = await deps.repos.tasks.get(t.id);
      return x?.status === 'done' ? x : null;
    }, 'the waiting task ran');
    // The task ran again (the campaign's other task, deliberately scheduled hours ahead, also became runnable).
    expect(calls.slice(runsBefore).some((c) => c.task?.id === t.id)).toBe(true);
    expect(done.result).toContain('Posted the answers.');
  });

  it('error: retried after 10 minutes', async () => {
    await setup();
    const t = await runOne(() => ({ outcome: 'error', summary: 'Ended by an error: overloaded' }));
    expect(t.status).toBe('todo');
    expect(Date.parse(t.notBefore!)).toBe(clock + 10 * MIN);
    expect(t.priority).toBe(50);
  });

  it('budget: back to todo right away while the agent sleeps until tomorrow', async () => {
    await setup();
    const t = await runOne(() => {
      deps.brain.spent = 100;
      return { outcome: 'budget', summary: 'Paused: Daily model budget reached.' };
    });
    expect(t.status).toBe('todo');
    expect(t.notBefore).toBeNull();
    await until(async () => (await sup.status()).phase === 'budget_exhausted', 'budget phase');
  });

  it('stopped by the owner: back to todo 15 minutes later', async () => {
    await setup();
    const mapped = runOne(async (opts) => {
      await untilAborted(opts.signal);
      return { outcome: 'stopped', summary: 'Stopped before finishing.' };
    });
    await until(async () => (await sup.status()).currentRun, 'run in progress');
    await sup.stopRun();
    const t = await mapped;
    expect(t.status).toBe('todo');
    expect(Date.parse(t.notBefore!)).toBe(clock + 15 * MIN);
    expect(String(calls[0]!.signal.reason)).toContain('owner stopped');
  });

  it('a run that hits the wall-clock cap counts as a failed attempt', async () => {
    await setup({ runCapMs: 20 });
    const t = await runOne(async (opts) => {
      await untilAborted(opts.signal);
      return { outcome: 'stopped', summary: 'Stopped before finishing.' };
    });
    expect(t.status).toBe('todo');
    expect(t.result).toContain('time limit');
    expect(Date.parse(t.notBefore!)).toBe(clock + 30 * MIN);
    expect(String(calls[0]!.signal.reason)).toContain('time limit');
  });
});

// ───────────────────────────────────────────── help requests

describe('owner answers', () => {
  async function blockedTask(): Promise<{ c: Campaign; task: Task; helpId: string }> {
    const c = await campaign();
    const task = await deps.repos.tasks.create({ campaignId: c.id, title: 'Post in the Acme forum', priority: 60 });
    const help = await deps.repos.help.create({ campaignId: c.id, taskId: task.id, kind: 'approval', title: 'May I post the audit offer?', detail: 'Text: ...', options: ['Approve', 'Decline'] });
    await deps.repos.tasks.update(task.id, { status: 'blocked', helpRequestId: help.id, blockedReason: 'Waiting for approval' });
    return { c, task, helpId: help.id };
  }

  it('resolved: the blocked task returns to the queue with a priority bump', async () => {
    await setup();
    const { task, helpId } = await blockedTask();
    const help = await deps.repos.help.resolve(helpId, 'Approve');
    await sup.onHelpClosed(help!);
    const t = (await deps.repos.tasks.get(task.id))!;
    expect(t).toMatchObject({ status: 'todo', priority: 70, helpRequestId: null, blockedReason: null });
    expect(events.some((e) => e.type === 'task.updated' && e.title.startsWith('Unblocked'))).toBe(true);
  });

  it('dismissed: the task is cancelled and a fact records the refusal', async () => {
    await setup();
    const { c, task, helpId } = await blockedTask();
    const help = await deps.repos.help.dismiss(helpId);
    await sup.onHelpClosed(help!);
    const t = (await deps.repos.tasks.get(task.id))!;
    expect(t.status).toBe('cancelled');
    const facts = await deps.repos.memories.list({ campaignId: c.id, kinds: ['fact'] });
    expect(facts).toHaveLength(1);
    expect(facts[0]!.title).toBe('Owner declined: May I post the audit offer?');
    expect(facts[0]!.campaignId).toBe(c.id);
    expect(events.some((e) => e.type === 'memory.saved')).toBe(true);
  });

  it('an answer to a question asked outside a task becomes a follow-up task', async () => {
    await setup();
    const c = await campaign();
    const run = await deps.repos.runs.update((await deps.repos.runs.create({ campaignId: c.id, kind: 'onboard', title: 'Onboarding' })).id, { status: 'completed' });
    const help = await deps.repos.help.create({ campaignId: c.id, runId: run!.id, kind: 'question', title: 'What does the Pro plan cost?' });
    await sup.onHelpClosed((await deps.repos.help.resolve(help.id, '$49 per month'))!);
    const follow = (await deps.repos.tasks.list({ campaignId: c.id })).find((t) => t.title.startsWith("Act on the owner's answer"));
    expect(follow?.description).toContain('$49 per month');
    expect(follow?.createdBy).toBe('system');
  });

  it('an answer that arrives before the task is parked still unblocks it', async () => {
    await setup();
    let first = true;
    const t = await runOne(async (opts, run) => {
      if (!first) return { outcome: 'done', summary: 'Posted in the Acme forum.' };
      first = false;
      const help = await deps.repos.help.create({ campaignId: opts.campaign.id, runId: run.id, taskId: opts.task!.id, kind: 'question', title: 'Which forum?' });
      await deps.repos.help.resolve(help.id, 'The Acme one');
      return { outcome: 'blocked', summary: 'Waiting for the owner', helpRequestId: help.id };
    });
    // Parked as blocked, unblocked by the re-check, then picked up and finished by the next run.
    const final = await until(async () => {
      const x = await deps.repos.tasks.get(t.id);
      return x?.status === 'done' ? x : null;
    }, 'done after the answer');
    expect(final.attempts).toBe(2);
    expect(final.helpRequestId).toBeNull();
    expect(events.some((e) => e.type === 'task.updated' && e.title.startsWith('Unblocked'))).toBe(true);
  });
});

// ───────────────────────────────────────────── objective, reflection, round-robin, status

describe('task runs', () => {
  it('builds the objective from earlier attempts, owner answers and recalled memories', async () => {
    await setup();
    const c = await campaign();
    const task = await deps.repos.tasks.create({ campaignId: c.id, title: 'Answer questions on the Acme forum', description: 'Help 3 bookkeepers.', priority: 80, createdBy: 'owner' });
    await deps.repos.tasks.update(task.id, { attempts: 1 });
    const earlier = await deps.repos.runs.create({ campaignId: c.id, taskId: task.id, kind: 'task', title: task.title });
    await deps.repos.runs.update(earlier.id, { status: 'failed', summary: 'The forum rejected links in the first post.' });
    const help = await deps.repos.help.create({ campaignId: c.id, taskId: task.id, kind: 'question', title: 'Which account?' });
    await deps.repos.help.resolve(help.id, 'Use the Acme Support account');
    const skill = await deps.repos.memories.create({ campaignId: null, kind: 'skill', title: 'Posting on the Acme forum', content: 'Questions board: new accounts cannot post links for 7 days.' });
    sup.start();
    await until(() => calls[0], 'task run');
    const objective = calls[0]!.objective;
    expect(objective).toContain('Help 3 bookkeepers.');
    expect(objective).toContain('The forum rejected links in the first post.');
    expect(objective).toContain('Use the Acme Support account');
    expect(objective).toContain(skill.id);
    expect(objective).toContain('The owner created this task');
  });

  it('reflects on runs with at least 3 steps and saves up to 3 memories', async () => {
    await setup();
    deps.brain.enqueueJson({
      memories: [
        { kind: 'lesson', title: 'Links in first posts get removed on the Acme forum', content: 'Two posts with links were removed within an hour; plain answers stayed up and got replies.', tags: ['acme-forum'], importance: 4 },
        { kind: 'skill', title: 'Replying on the Acme forum', content: 'Open the thread, click Reply under the last post, write plain text, then press Post reply.', scope: 'global' },
        { kind: 'nonsense', title: 'x', content: 'y' },
      ],
    });
    const t = await runOne(() => ({ outcome: 'done', summary: 'Answered 3 questions.', steps: 4 }));
    expect(t.status).toBe('done');
    const saved = await until(async () => {
      const list = await deps.repos.memories.list({ kinds: ['lesson', 'skill'] });
      return list.length === 2 ? list : null;
    }, 'reflection memories');
    expect(saved.find((m) => m.kind === 'lesson')!.campaignId).toBe(t.campaignId);
    expect(saved.find((m) => m.kind === 'skill')!.campaignId).toBeNull();
    expect(deps.brain.calls[0]!.meta.role).toBe('fast');
    expect(events.filter((e) => e.type === 'memory.saved')).toHaveLength(2);
  });

  it('does not reflect on short runs', async () => {
    await setup();
    await runOne(() => ({ outcome: 'done', summary: 'Quick one.', steps: 2 }));
    await until(async () => (await sup.status()).phase === 'idle', 'idle');
    expect(deps.brain.calls).toHaveLength(0);
  });

  it('serves the task queues of several campaigns round-robin', async () => {
    await setup();
    const a = await campaign('Alpha');
    const b = await campaign('Beta');
    for (const c of [a, b]) {
      await deps.repos.tasks.create({ campaignId: c.id, title: `${c.name} one`, priority: 90 });
      await deps.repos.tasks.create({ campaignId: c.id, title: `${c.name} two`, priority: 80 });
    }
    sup.start();
    await until(() => calls.length >= 4, 'four task runs');
    expect(calls.slice(0, 4).map((o) => o.task!.title)).toEqual(['Alpha one', 'Beta one', 'Alpha two', 'Beta two']);
  });

  it('reports waiting_human while the owner holds the browser during a browser run', async () => {
    await setup();
    taskScript = async (opts) => {
      await untilAborted(opts.signal);
      return { outcome: 'stopped', summary: 'Stopped.' };
    };
    const c = await campaign();
    await deps.repos.tasks.create({ campaignId: c.id, title: 'Sign up on the forum', priority: 90 });
    sup.start();
    const working = await until(async () => {
      const x = await sup.status();
      return x.phase === 'working' ? x : null;
    }, 'working');
    // Shown after the "Working" label (and the task row), so the detail is the task itself, not "Working on: …".
    expect(working.detail).toBe('Sign up on the forum');
    deps.browser.setControl('human');
    const s = await until(async () => {
      const x = await sup.status();
      return x.phase === 'waiting_human' ? x : null;
    }, 'waiting_human');
    expect(s.control).toBe('human');
    expect(s.detail).toContain('control the browser');
    await until(() => events.find((e) => e.type === 'agent.status' && (e.data as { phase?: string }).phase === 'waiting_human'), 'status event');
    deps.browser.setControl('agent');
  });
});
