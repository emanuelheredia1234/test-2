import { expect } from 'vitest';
import type { RunDetail } from '../../shared/api';
import type { AgentStatus, Campaign, HelpRequest, Run, Task } from '../../shared/types';
import type { E2E } from './harness';
import { RequestView, type RecordedCall } from './scripted-provider';

/** Shared setup for the owner-in-the-loop scenarios (live control, sign-in, vault, persistence, recovery, switches). */

export const OWNER_PASSWORD = 'owner loop password 42';
export const API_KEY = 'sk-ant-e2e-ownerloop-SECRETKEY-0123456789';

/** Settings that keep the supervisor on the scripted work only (no learning sprints, no reviews). */
export const QUIET_SETTINGS = { idleSeconds: 0, learning: { enabled: false, everyHours: 24 }, review: { everyHours: 24 * 30 } };

const BRIEF = {
  name: 'Larkspur',
  oneLiner: 'Booking and billing app for independent dog walkers',
  description: 'Clients book walks from a shared link; invoices go out automatically every Friday.',
  category: 'Business software for pet-care services',
  audience: ['Independent dog walkers'],
  painPoints: ['Chasing unpaid invoices'],
  benefits: ['Saves around four hours of admin a week'],
  features: ['Online booking', 'Automatic invoicing'],
  pricing: 'Solo $19/month',
  offer: '14-day free trial',
  proof: [],
  objections: [],
  differentiators: [],
  tone: 'Friendly and practical',
  keywords: [],
  constraints: [],
  unknowns: [],
};

/** First run, provider key, an onboarded active campaign (onboarding itself is the golden path's business). */
export async function ownerWithCampaign(h: E2E, opts: { login?: boolean } = {}): Promise<Campaign> {
  if (opts.login === false) await h.login(OWNER_PASSWORD);
  else await h.setup(OWNER_PASSWORD);
  await h.api.put('/api/providers/anthropic/key', { apiKey: API_KEY });
  const draft = await h.api.post<Campaign>('/api/campaigns', { name: 'Larkspur', goal: 'A dog walker starts a free trial', status: 'draft' });
  await h.api.patch(`/api/campaigns/${draft.id}`, { brief: BRIEF, strategy: '## Strategy\n- Channel: the Murmur community.' });
  await h.deps.repos.campaigns.update(draft.id, { onboardedAt: new Date() });
  // A task far in the future keeps the backlog non-empty, so the supervisor never plans on its own.
  await h.deps.repos.tasks.create({
    campaignId: draft.id,
    title: 'Parked: answer replies next week',
    description: 'Not part of these scenarios.',
    kind: 'engage',
    priority: 1,
    notBefore: new Date(Date.now() + 7 * 86_400_000),
    createdBy: 'owner',
  });
  return h.api.patch<Campaign>(`/api/campaigns/${draft.id}`, { status: 'active' });
}

export async function addTask(h: E2E, campaignId: string, title: string, description = ''): Promise<Task> {
  return h.api.post<Task>('/api/tasks', { campaignId, title, description, kind: 'publish', priority: 80 });
}

export const isTask = (title: string) => (v: RequestView) => v.runKind === 'task' && (v.runTitle ?? '') === title;
export const isReflection = (v: RequestView) => v.system.includes('finished run');

/** A promise the test resolves later (to hold a scripted model answer until the test has done its part). */
export interface Gate<T = void> {
  promise: Promise<T>;
  open(value: T): void;
  opened: boolean;
}
export function gate<T = void>(): Gate<T> {
  let open!: (value: T) => void;
  const g: Gate<T> = {
    promise: new Promise<T>((resolve) => (open = resolve)),
    open: (value: T) => {
      g.opened = true;
      open(value);
    },
    opened: false,
  };
  return g;
}

export async function waitTask(h: E2E, taskId: string, statuses: Task['status'][], timeout = 120_000): Promise<Task> {
  return h.waitFor(
    async () => {
      const t = (await h.api.get<Task[]>('/api/tasks?limit=500')).find((x) => x.id === taskId);
      return t && statuses.includes(t.status) ? t : null;
    },
    { timeout, message: () => `task ${taskId} to become ${statuses.join('/')}; pending script: ${h.llm.pending.join(', ')}` },
  );
}

/**
 * Waits for the task's run to end, whatever the outcome. A new task starts as `todo`, so `todo` only counts
 * once a run for the task exists and none is still running (the task went back to the backlog).
 */
export async function waitSettled(h: E2E, taskId: string, timeout = 120_000): Promise<Task> {
  return h.waitFor(
    async () => {
      const t = (await h.api.get<Task[]>('/api/tasks?limit=500')).find((x) => x.id === taskId);
      if (!t || t.status === 'in_progress') return null;
      if (t.status !== 'todo') return t;
      const runs = await runsOf(h, taskId);
      return runs.length > 0 && runs.every((r) => r.status !== 'running') ? t : null;
    },
    { timeout, message: () => `task ${taskId} to settle; pending script: ${h.llm.pending.join(', ')}` },
  );
}

export async function runsOf(h: E2E, taskId: string): Promise<Run[]> {
  return h.api.get<Run[]>(`/api/runs?taskId=${taskId}`);
}

export async function runDetail(h: E2E, runId: string): Promise<RunDetail> {
  return h.api.get<RunDetail>(`/api/runs/${runId}`);
}

export async function agentStatus(h: E2E): Promise<AgentStatus> {
  return (await h.api.get<{ agent: AgentStatus }>('/api/state')).agent;
}

export async function openHelp(h: E2E): Promise<HelpRequest[]> {
  return h.api.get<HelpRequest[]>('/api/help?status=open');
}

/** "<tool>:<ok>" per action, one string per step. */
export function actionsOf(detail: RunDetail): string[] {
  return detail.steps.map((s) => s.actions.map((a) => `${a.tool}:${a.ok}`).join(','));
}

/** Centre point of the first element line matching `match` in a request's page snapshot ("... (640,220)"). */
export function pointOf(v: RequestView, match: RegExp): { x: number; y: number } {
  const line = v.elementLines().find((e) => match.test(e.line))?.line;
  const m = line && /\((\d+),(\d+)\)\s*$/.exec(line);
  if (!m) throw new Error(`no element with coordinates matches ${String(match)}:\n${v.elementLines().map((e) => e.line).join('\n')}`);
  return { x: Number(m[1]), y: Number(m[2]) };
}

/** Width and height from a JPEG's SOF marker; throws when the data is not a well-formed JPEG. */
export function jpegSize(data: Buffer): { width: number; height: number } {
  if (data[0] !== 0xff || data[1] !== 0xd8) throw new Error('not a JPEG (no SOI marker)');
  let i = 2;
  while (i + 9 < data.length) {
    if (data[i] !== 0xff) throw new Error(`corrupt JPEG segment at ${i}`);
    const marker = data[i + 1]!;
    const length = data.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7) };
    }
    i += 2 + length;
  }
  throw new Error('no SOF marker in the JPEG');
}

function describeCall(c: RecordedCall): string {
  const v = new RequestView(c.req);
  return `${c.kind} ${v.runKind ?? ''} ${v.runTitle ?? v.system.slice(0, 80)} step ${v.step ?? '-'}`;
}

/** The suite asked the model nothing it did not script, and used every scripted answer. */
export function expectScriptDone(h: E2E): void {
  expect(h.llm.scriptErrors).toEqual([]);
  expect(h.llm.unscripted.map(describeCall)).toEqual([]);
  expect(h.llm.pending).toEqual([]);
}

/** Everything a secret must never be part of: model requests, SSE events seen, run steps, chat, logs, the database. */
export async function expectNowhere(h: E2E, secret: string, extra: { events?: unknown[] } = {}): Promise<void> {
  expect(secret.length).toBeGreaterThanOrEqual(8);
  expect(h.llm.everything(), 'model requests').not.toContain(secret);
  expect(h.logs.join('\n'), 'log lines').not.toContain(secret);
  if (extra.events) expect(JSON.stringify(extra.events), 'events').not.toContain(secret);
  const stored = await h.api.get<unknown[]>('/api/events?limit=500');
  expect(JSON.stringify(stored), 'stored events').not.toContain(secret);
  expect(JSON.stringify(await h.api.get('/api/messages?limit=500')), 'chat messages').not.toContain(secret);
  for (const run of await h.api.get<Run[]>('/api/runs?limit=200')) {
    expect(JSON.stringify(await runDetail(h, run.id)), `run ${run.id}`).not.toContain(secret);
  }
  expect(await h.dbText(), 'database').not.toContain(secret);
}
