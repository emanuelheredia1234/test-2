import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppState, Campaign, ChatMessage, Memory, Run, Task, TrackedLink } from '../../shared/types';
import { CHROMIUM_AVAILABLE, startE2E, type E2E } from './harness';
import { agentStatus, describeCall, expectQuiet, expectScriptClean, firstRun, isRun, onboard, STRATEGY_V1, waitResting, waitRunEnded, waitTaskFinal } from './si-story';

/**
 * The selling loop over time on the real stack, with the supervisor's clock moved forward by the test:
 * an empty backlog is re-planned at most once per hour and the agent otherwise stays quiet; real funnel activity
 * (a visit, a lead, a sale) is seen by the daily strategy review, which rewrites the strategy and adds tasks, followed
 * by the learning sprint; finally the daily model budget runs out in the middle of a run and raising it resumes work.
 */

const HOUR = 3_600_000;
const LANDING_TASK = 'Publish the trial landing page';
const SALE_USD = 228;
const STRATEGY_V2 = '## Strategy v2\n- Murmur brought the only lead and the only sale: double down there (2 posts a week).\n- Drop cold directories.';
const NEW_TASKS = ['Post a Walk Report Card story on Murmur', 'Follow up with the trial lead from Murmur'];
const LEARNED = 'Lead with the Walk Report Card in community posts';

const LANDING_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Larkspur trial</title></head>
<body><main>
<h1>Spend your day walking dogs, not chasing invoices</h1>
<form data-lead-form>
  <label>Name <input name="name"></label>
  <label>Email <input name="email" type="email"></label>
  <button type="submit">Start my free trial</button>
</form>
<p data-thanks style="display:none" id="thanks">Thanks!</p>
</main></body></html>`;

describe.skipIf(!CHROMIUM_AVAILABLE)('selling loop over time: empty backlog, daily review, learning sprint, budget', () => {
  let h: E2E;
  let campaign: Campaign;
  /** How far the supervisor's clock runs ahead of the real one. */
  let offset = 0;
  const shifted = () => Date.now() + offset;
  const planRuns = async () => (await h.api.get<Run[]>(`/api/runs?campaignId=${campaign.id}&limit=100`)).filter((r) => r.kind === 'review' && r.title.startsWith('Plan the next tasks'));

  beforeAll(async () => {
    h = await startE2E({
      supervisor: { now: () => new Date(Date.now() + offset), timing: { noProviderMs: 2_000, errorBackoffMinMs: 1_000, errorBackoffMaxMs: 10_000 } },
    });
    await firstRun(h);
  }, 180_000);

  afterAll(async () => {
    await h?.stop();
  }, 120_000);

  it('1. with every task done the agent plans new work at most once an hour and is otherwise quiet', async () => {
    h.llm.steps(isRun('task', LANDING_TASK), [
      {
        name: 'landing: page and link',
        reply: () => [
          { name: 'save_landing_page', args: { title: 'Larkspur trial', slug: 'trial', html: LANDING_HTML, publish: true } },
          { name: 'create_tracked_link', args: { target_url: `${h.baseUrl}/p/trial`, channel: 'murmur', label: 'Murmur post' } },
        ],
      },
      { name: 'landing: finish', reply: [{ name: 'finish', args: { status: 'done', summary: 'Published /p/trial and a tracked link for Murmur.' } }] },
    ]);
    const plan = (n: number) =>
      h.llm.step(
        `plan review ${n}`,
        (v) => {
          expect(v.stable[0]).toContain('The backlog has no tasks left to work on');
          expect(v.stable[0]).toContain(LANDING_TASK);
          return [{ name: 'finish', args: { status: 'done', summary: 'The foundations are in place; nothing new to add before the results come in.' } }];
        },
        { match: isRun('review', 'Plan the next tasks') },
      );
    plan(1);
    campaign = await onboard(h, {
      parked: false,
      extraTasks: [{ title: LANDING_TASK, description: 'Publish a landing page with a lead form and create a tracked link for Murmur.', kind: 'setup', priority: 80 }],
    });
    await waitTaskFinal(h, (await h.api.get<Task[]>(`/api/tasks?campaignId=${campaign.id}`)).find((t) => t.title === LANDING_TASK)!.id);
    await h.waitFor(async () => (await planRuns()).some((r) => r.status === 'completed'), { message: 'the first planning run' });
    const resting = await waitResting(h);
    expect(resting.phase).toBe('idle');
    const planStart = Date.parse((await planRuns())[0]!.startedAt);
    // Next wake-up: planning again one hour after the last planning run (nothing else is due earlier).
    expect(Math.abs(Date.parse(resting.nextWakeAt!) - (planStart + HOUR))).toBeLessThan(5_000);
    expect(resting.detail).toContain('planning new tasks');

    // Nudged awake again and again, it decides there is nothing to do without asking the model.
    await expectQuiet(h, 5_000, () => h.api.post('/api/agent/wake'));
    expect(await planRuns()).toHaveLength(1);

    // An hour later (supervisor clock), it plans exactly once more.
    plan(2);
    offset += HOUR + 60_000;
    await h.api.post('/api/agent/wake');
    await h.waitFor(async () => (await planRuns()).filter((r) => r.status === 'completed').length === 2, { message: 'the second planning run' });
    await waitResting(h);
    await expectQuiet(h, 3_000, () => h.api.post('/api/agent/wake'));
    expect(await planRuns()).toHaveLength(2);
    expectScriptClean(h);
  });

  it('2. funnel activity is seen by the daily review (strategy, tasks) and the learning sprint follows', async () => {
    // A buyer clicks the tracked link, views the page and leaves a lead; the sale arrives through the webhook.
    const [link] = await h.api.get<TrackedLink[]>(`/api/links?campaignId=${campaign.id}`);
    const ctx = await h.visitor();
    const page = await ctx.newPage();
    await page.goto(link!.url);
    await page.fill('input[name="name"]', 'Robin Vale');
    await page.fill('input[name="email"]', 'robin@walkies.example');
    await Promise.all([page.waitForURL(/\/p\/trial\?thanks=1$/), page.click('button[type="submit"]')]);
    await ctx.close();
    const hook = await fetch(`${h.baseUrl}/hook/conversion/${campaign.id}?key=${encodeURIComponent(campaign.webhookKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: SALE_USD, email: 'robin@walkies.example' }),
    });
    expect(hook.status).toBe(200);
    await h.waitFor(async () => (await h.api.get<{ totals: { conversions: number } }>(`/api/metrics?campaignId=${campaign.id}&days=7`)).totals.conversions === 1, {
      message: 'the sale in the metrics',
    });

    const review = isRun('review', 'Strategy review');
    h.llm.steps(review, [
      {
        name: 'review: read the numbers',
        reply: (v) => {
          const objective = v.stable[0]!;
          expect(objective).toMatch(/page views 1 \(/);
          expect(objective).toMatch(/link clicks 1 \(/);
          expect(objective).toMatch(/leads 1 \(/);
          expect(objective).toMatch(/sales 1 \(/);
          expect(objective).toContain(`- New leads: 1 (by source: murmur 1; by status: won 1)`);
          expect(objective).toContain(`- Sales recorded: 1 (revenue ${SALE_USD.toFixed(2)}; by source: webhook 1)`);
          expect(objective).toContain(`Tasks done (1):`);
          expect(objective).toContain(LANDING_TASK);
          // Lead contents are untrusted and stay out of the objective.
          expect(objective).not.toContain('robin@walkies.example');
          return [{ name: 'get_metrics', args: { days: 7 } }];
        },
      },
      {
        name: 'review: strategy, tasks, lesson, report',
        reply: (v) => {
          const metrics = v.previousResult('get_metrics') ?? '';
          expect(metrics).toContain('leads 1');
          expect(metrics).toContain('sales 1');
          expect(metrics).toContain(`revenue $${SALE_USD} (`);
          expect(metrics).toContain('murmur 1 clicks/1 leads');
          return [
            { name: 'update_strategy', args: { strategy: STRATEGY_V2 } },
            { name: 'add_task', args: { title: NEW_TASKS[0], description: 'Share one Walk Report Card story with the tracked link.', kind: 'publish', priority: 70, delay_hours: 48 } },
            { name: 'add_task', args: { title: NEW_TASKS[1], description: 'Check in with the trial lead about onboarding.', kind: 'outreach', priority: 80, delay_hours: 48 } },
            { name: 'save_memory', args: { kind: 'lesson', title: 'Murmur converts: 1 click, 1 lead, 1 sale', content: 'The first Murmur post produced 1 click, 1 lead and a $228 sale within a day; community posts beat directories here.' } },
            { name: 'message_owner', args: { content: `Weekly review: 1 lead and a $${SALE_USD} sale, both from Murmur. I am doubling down there.` } },
          ];
        },
      },
      { name: 'review: finish', reply: [{ name: 'finish', args: { status: 'done', summary: 'Strategy v2 written, two tasks added.' } }] },
    ]);
    h.llm.steps(isRun('learn'), [
      {
        name: 'learning sprint: study and save',
        reply: (v) => {
          expect(v.stable[0]).toContain('Learning sprint: get better at selling THIS product');
          expect(v.stable[0]).toMatch(/leads 1 \(/);
          expect(v.system).toContain('Strategy v2');
          return [{ name: 'save_memory', args: { kind: 'playbook', title: LEARNED, content: 'Community posts that open with a real Walk Report Card get more replies than feature lists; show the card first, then the trial link.', source: 'own analysis of Murmur results' } }];
        },
      },
      { name: 'learning sprint: finish', reply: [{ name: 'finish', args: { status: 'done', summary: 'Saved one playbook entry about community posts.' } }] },
    ]);

    const before = await h.api.get<Campaign>(`/api/campaigns/${campaign.id}`);
    expect(before.lastReviewAt).toBeNull();
    expect(before.lastLearnAt).toBeNull();
    offset += 25 * HOUR;
    const movedTo = shifted();
    await h.api.post('/api/agent/wake');

    const after = await h.waitFor(
      async () => {
        const c = await h.api.get<Campaign>(`/api/campaigns/${campaign.id}`);
        return c.lastReviewAt && c.lastLearnAt ? c : null;
      },
      { timeout: 120_000, message: () => `review and learning sprint; pending: ${h.llm.pending.join(', ')}` },
    );
    expect(after.strategy).toBe(STRATEGY_V2);
    expect(after.strategy).not.toBe(STRATEGY_V1);
    // Both timestamps come from the supervisor's (moved) clock.
    expect(Date.parse(after.lastReviewAt!)).toBeGreaterThanOrEqual(movedTo - 1_000);
    expect(Date.parse(after.lastLearnAt!)).toBeGreaterThanOrEqual(Date.parse(after.lastReviewAt!));
    const tasks = await h.api.get<Task[]>(`/api/tasks?campaignId=${campaign.id}`);
    for (const title of NEW_TASKS) expect(tasks.find((t) => t.title === title)).toMatchObject({ status: 'todo', createdBy: 'agent' });
    const runs = await h.api.get<Run[]>(`/api/runs?campaignId=${campaign.id}&limit=100`);
    const reviewRun = runs.find((r) => r.title.startsWith('Strategy review'));
    const learnRun = runs.find((r) => r.kind === 'learn');
    expect(reviewRun).toMatchObject({ kind: 'review', status: 'completed', steps: 3 });
    expect(learnRun).toMatchObject({ status: 'completed', steps: 2 });
    expect(Date.parse(learnRun!.startedAt)).toBeGreaterThan(Date.parse(reviewRun!.startedAt));
    const messages = await h.api.get<ChatMessage[]>(`/api/messages?campaignId=${campaign.id}`);
    expect(messages.some((m) => m.role === 'agent' && m.content.startsWith('Weekly review: 1 lead'))).toBe(true);
    const memories = await h.api.get<Memory[]>(`/api/memories?campaignId=${campaign.id}&limit=200`);
    expect(memories.map((m) => `${m.kind}:${m.title}`)).toEqual(expect.arrayContaining(['lesson:Murmur converts: 1 click, 1 lead, 1 sale', `playbook:${LEARNED}`]));

    // Nothing else is due: the new tasks wait 48 hours, the next review and sprint a day.
    const resting = await waitResting(h);
    expect(resting.phase).toBe('idle');
    await expectQuiet(h, 3_000, () => h.api.post('/api/agent/wake'));
    expectScriptClean(h);
  });

  it('3. the daily budget runs out in the middle of a run: clean stop, budget_exhausted, quiet; raising it resumes', async () => {
    const title = 'Write three Murmur post drafts';
    const spentBefore = (await agentStatus(h)).spentTodayUsd;
    // The first step of the run alone costs about $1 (250k input tokens on claude-opus-5-5 at $4 per million).
    await h.api.patch('/api/settings', { dailyBudgetUsd: Math.round((spentBefore + 0.5) * 100) / 100 });
    h.llm.step(
      'budget: an expensive first step',
      { calls: [{ name: 'update_plan', args: { plan: '- [ ] draft 1\n- [ ] draft 2\n- [ ] draft 3' } }], usage: { inputTokens: 250_000 } },
      { match: isRun('task', title) },
    );
    const task = await h.api.post<Task>('/api/tasks', { campaignId: campaign.id, title, description: 'Draft three posts for Murmur.', kind: 'content', priority: 95 });
    const first = await waitRunEnded(h, task.id);
    expect(first.run).toMatchObject({ status: 'stopped', steps: 1 });
    expect(first.run.summary).toMatch(/^Paused: Daily model budget reached/);
    expect(first.task).toMatchObject({ status: 'todo', attempts: 1 });
    expect(h.llm.requests('tools', isRun('task', title))).toHaveLength(1);

    const exhausted = await h.waitFor(async () => {
      const a = await agentStatus(h);
      return a.phase === 'budget_exhausted' ? a : null;
    }, { message: 'phase budget_exhausted' });
    expect(exhausted.spentTodayUsd).toBeGreaterThanOrEqual(exhausted.dailyBudgetUsd);
    expect(exhausted.detail).toContain("Today's model budget is used up");
    expect(exhausted.currentRun).toBeNull();
    // No model calls at all while the budget is used up, however often the agent is woken.
    await expectQuiet(h, 4_000, () => h.api.post('/api/agent/wake'));

    // The spend in /api/state is exactly the sum of today's usage rows.
    const state = await h.api.get<AppState>('/api/state');
    const [{ total }] = await h.deps.db.query<{ total: number }>(
      `SELECT coalesce(sum(cost_usd), 0)::float8 AS total FROM usage WHERE ts >= $1`,
      [new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z')],
    );
    expect(state.agent.spentTodayUsd).toBeCloseTo(total, 6);
    const [{ n }] = await h.deps.db.query<{ n: number }>('SELECT count(*)::int AS n FROM usage WHERE run_id = $1', [first.run.id]);
    expect(n).toBe(1);

    // Raising the budget wakes the agent and the task is picked up again.
    h.llm.step('budget: finish after raising the budget', (v) => {
      expect(v.stable[0]).toContain('## Earlier attempts');
      return [{ name: 'finish', args: { status: 'done', summary: 'Three drafts saved in the plan notes.' } }];
    }, { match: isRun('task', title) });
    await h.api.patch('/api/settings', { dailyBudgetUsd: Math.ceil(state.agent.spentTodayUsd + 100) });
    const done = await waitTaskFinal(h, task.id);
    expect(done.status).toBe('done');
    await waitResting(h);
    expect(h.llm.unscripted.map(describeCall)).toEqual([]);
    expectScriptClean(h);
  });
});
