import { expect } from 'vitest';
import type { AgentStatus, Campaign, Run, Task } from '../../shared/types';
import type { RunDetail } from '../../shared/api';
import type { E2E } from './harness';
import { RequestView, type RecordedCall } from './scripted-provider';

/**
 * Shared steps for the self-improvement / selling-loop / safety suites (learning, review-budget, model-failures,
 * safety): first run, a quickly onboarded campaign whose only task is parked for later, and small waiting helpers.
 */

export const PASSWORD = 'e2e owner password for the selling loop';
export const ANTHROPIC_KEY = 'sk-ant-e2e-selfimprove-0123456789SECRET';

export const STRATEGY_V1 = '## Strategy v1\n- Segment: solo dog walkers.\n- Channel: community posts with tracked links.';
export const PARKED_TASK = 'Answer replies on Murmur (parked for later)';

export const isRun = (kind: string, title?: string) => (v: RequestView) => v.runKind === kind && (!title || (v.runTitle ?? '').includes(title));

export function describeCall(c: RecordedCall): string {
  const v = new RequestView(c.req);
  return `${c.kind} ${v.runKind ?? ''} ${v.runTitle ?? v.system.slice(0, 80)} step ${v.step ?? '-'}`;
}

/** First run, the Anthropic key and the business identity. */
export async function firstRun(h: E2E): Promise<void> {
  await h.setup(PASSWORD);
  await h.api.put('/api/providers/anthropic/key', { apiKey: ANTHROPIC_KEY });
  await h.api.patch('/api/settings', { business: { businessName: 'Larkspur Software LLC', email: 'hello@larkspur.example', website: h.sites.business.url('/') } });
}

/**
 * Creates an active campaign from notes only (no website or files, so the brief is the minimal one built without a
 * model call) and lets the real supervisor onboard it with a two-step
 * onboarding run (strategy + one task parked 72 hours ahead, so the backlog is never empty but nothing runs by itself).
 * `extraTasks` are added by the onboarding run as well; `parked: false` leaves the parked task out.
 */
export async function onboard(h: E2E, opts: { name?: string; extraTasks?: Record<string, unknown>[]; parked?: boolean } = {}): Promise<Campaign> {
  const name = opts.name ?? 'Larkspur';
  h.llm.steps(isRun('onboard'), [
    {
      name: 'onboard: strategy and tasks',
      reply: [
        { name: 'update_strategy', args: { strategy: STRATEGY_V1 } },
        ...(opts.parked === false
          ? []
          : [{ name: 'add_task', args: { title: PARKED_TASK, description: 'Check replies to the launch post and answer questions.', kind: 'engage', priority: 40, delay_hours: 72 } }]),
        ...(opts.extraTasks ?? []).map((args) => ({ name: 'add_task', args })),
      ],
    },
    { name: 'onboard: finish', reply: [{ name: 'finish', args: { status: 'done', summary: 'Strategy written and tasks created.' } }] },
  ]);
  let campaign = await h.api.post<Campaign>('/api/campaigns', {
    name,
    goal: 'A dog walker starts a free trial',
    ctaUrl: h.sites.business.url('/pricing'),
    notes: 'Larkspur: booking and billing for independent dog walkers. Solo $19/month, Pack $39/month, 14-day free trial.',
    status: 'draft',
  });
  await h.api.post('/api/agent/enable');
  campaign = await h.api.patch<Campaign>(`/api/campaigns/${campaign.id}`, { status: 'active' });
  return h.waitFor(
    async () => {
      const c = await h.api.get<Campaign>(`/api/campaigns/${campaign.id}`);
      return c.onboardedAt ? c : null;
    },
    { timeout: 120_000, message: () => `onboarding; pending script: ${h.llm.pending.join(', ')}` },
  );
}

export async function addTask(h: E2E, campaign: Campaign, title: string, description: string, priority = 90): Promise<Task> {
  return h.api.post<Task>('/api/tasks', { campaignId: campaign.id, title, description, kind: 'other', priority });
}

const FINAL: Task['status'][] = ['done', 'failed', 'blocked'];

/** Waits until the task's latest run has ended (the run, not only the task: failed attempts go back to todo). */
export async function waitRunEnded(h: E2E, taskId: string, opts: { runs?: number; timeout?: number } = {}): Promise<{ task: Task; run: Run; detail: RunDetail }> {
  const wanted = opts.runs ?? 1;
  const run = await h.waitFor(
    async () => {
      const runs = await h.api.get<Run[]>(`/api/runs?taskId=${taskId}`);
      return runs.length >= wanted && runs[0]!.status !== 'running' ? runs[0] : null;
    },
    { timeout: opts.timeout ?? 180_000, message: () => `run ${wanted} of task ${taskId} to end; pending script: ${h.llm.pending.join(', ')}` },
  );
  // The supervisor maps the outcome onto the task right after the run ends.
  const task = await h.waitFor(
    async () => {
      const t = await getTask(h, taskId);
      return t && t.status !== 'in_progress' ? t : null;
    },
    { timeout: 30_000, message: `task ${taskId} to leave in_progress` },
  );
  const detail = await h.api.get<RunDetail>(`/api/runs/${run.id}`);
  return { task, run, detail };
}

export async function getTask(h: E2E, taskId: string): Promise<Task | undefined> {
  return (await h.api.get<Task[]>('/api/tasks?limit=500')).find((t) => t.id === taskId);
}

export async function waitTaskFinal(h: E2E, taskId: string, timeout = 180_000): Promise<Task> {
  return h.waitFor(
    async () => {
      const t = await getTask(h, taskId);
      return t && FINAL.includes(t.status) ? t : null;
    },
    { timeout, message: () => `task ${taskId} to finish; pending script: ${h.llm.pending.join(', ')}` },
  );
}

export async function agentStatus(h: E2E): Promise<AgentStatus> {
  return (await h.api.get<{ agent: AgentStatus }>('/api/state')).agent;
}

/** The supervisor is resting (idle / waiting) with no run in progress. */
export async function waitResting(h: E2E, timeout = 60_000): Promise<AgentStatus> {
  return h.waitFor(
    async () => {
      const a = await agentStatus(h);
      return (a.phase === 'idle' || a.phase === 'waiting_human') && !a.currentRun ? a : null;
    },
    { timeout, message: () => `the agent to rest; pending script: ${h.llm.pending.join(', ')}` },
  );
}

/** Polls for `ms` and fails as soon as the model receives a request (the agent must stay quiet meanwhile). */
export async function expectQuiet(h: E2E, ms: number, poke?: () => Promise<unknown>): Promise<void> {
  const before = h.llm.calls.length;
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (poke) await poke();
    await new Promise((r) => setTimeout(r, 250));
    expect(h.llm.calls.slice(before).map(describeCall)).toEqual([]);
  }
}

export function expectScriptClean(h: E2E): void {
  expect(h.llm.scriptErrors).toEqual([]);
  expect(h.llm.unscripted.map(describeCall)).toEqual([]);
  expect(h.llm.pending).toEqual([]);
}
