import type { AppSettings, Campaign, ChatMessage, Task } from '../../../shared/types';
import { activitySince, hasActivity } from './review';
import { type CycleEnv, HOUR_MS, when } from './env';

export type Work =
  | { kind: 'onboard'; campaign: Campaign }
  | { kind: 'chat'; campaign: Campaign; messages: ChatMessage[] }
  | { kind: 'review'; campaign: Campaign; since: Date; mode: 'full' | 'plan' }
  | { kind: 'learn'; campaign: Campaign }
  | { kind: 'task'; campaign: Campaign; task: Task };

/** Nothing to do now: how to wait and until when. */
export interface Rest {
  kind: 'rest';
  phase: 'idle' | 'waiting_human';
  detail: string;
  wakeAt: Date | null;
}

/** The status line shown while the work runs, next to the "Working" label: for a task, just its title. */
export function describeWork(work: Work): string {
  switch (work.kind) {
    case 'onboard':
      return `Onboarding "${work.campaign.name}": reading the product, researching the market and writing the plan.`;
    case 'chat':
      return 'Answering your message.';
    case 'review':
      return work.mode === 'full' ? `Reviewing the results of "${work.campaign.name}" and updating the strategy.` : `Planning the next tasks for "${work.campaign.name}".`;
    case 'learn':
      return `Learning sprint for "${work.campaign.name}".`;
    case 'task':
      return work.task.title;
  }
}

/** The shortened planning review refills an empty backlog at most this often per campaign. */
export const PLAN_INTERVAL_MS = HOUR_MS;

const reviewSince = (c: Campaign) => new Date(c.lastReviewAt ?? c.onboardedAt ?? c.createdAt);
const learnSince = (c: Campaign) => new Date(c.lastLearnAt ?? c.onboardedAt ?? c.createdAt);

/** Rotate so the campaign after the one served last comes first (round-robin over the task queues). */
function rotate(campaigns: Campaign[], lastId: string | null): Campaign[] {
  const i = lastId ? campaigns.findIndex((c) => c.id === lastId) : -1;
  return i < 0 ? campaigns : [...campaigns.slice(i + 1), ...campaigns.slice(0, i + 1)];
}

/**
 * The next piece of work for the active campaigns, in priority order: onboarding → owner chat → strategy review →
 * learning sprint → next task (round-robin) → planning when a backlog is empty. Otherwise how long to rest.
 */
export async function decide(env: CycleEnv, campaigns: Campaign[], settings: AppSettings): Promise<Work | Rest> {
  const { repos } = env.deps;
  const now = env.now();
  const t = now.getTime();
  const memo = env.memo;

  for (const c of campaigns) {
    if (!c.onboardedAt && memo.onboardRetryAt(c.id) <= t) return { kind: 'onboard', campaign: c };
  }
  const ready = campaigns.filter((c) => c.onboardedAt);

  if (memo.until('chat') <= t) {
    const chat = await chatWork(env, campaigns, ready);
    if (chat) return chat;
  }

  const reviewMs = settings.review.everyHours * HOUR_MS;
  for (const c of ready) {
    const since = reviewSince(c);
    if (since.getTime() + reviewMs > t || memo.until(`review:${c.id}`) > t) continue;
    if (hasActivity(await activitySince(env.deps, c.id, since))) return { kind: 'review', campaign: c, since, mode: 'full' };
  }

  if (settings.learning.enabled) {
    const learnMs = settings.learning.everyHours * HOUR_MS;
    for (const c of ready) {
      if (learnSince(c).getTime() + learnMs <= t && memo.until(`learn:${c.id}`) <= t) return { kind: 'learn', campaign: c };
    }
  }

  for (const c of rotate(ready, memo.lastTaskCampaign)) {
    const task = await repos.tasks.nextRunnable(c.id);
    if (task) {
      memo.lastTaskCampaign = c.id;
      return { kind: 'task', campaign: c, task };
    }
  }

  for (const c of ready) {
    const counts = await repos.tasks.counts(c.id);
    const lastPlan = memo.lastPlanAt.get(c.id) ?? 0;
    if (counts.todo + counts.in_progress === 0 && lastPlan + PLAN_INTERVAL_MS <= t) {
      return { kind: 'review', campaign: c, since: reviewSince(c), mode: 'plan' };
    }
  }

  return rest(env, campaigns, ready, settings);
}

async function chatWork(env: CycleEnv, campaigns: Campaign[], ready: Campaign[]): Promise<Work | null> {
  const { repos } = env.deps;
  const unseen = await repos.messages.unseenByAgent();
  const first = unseen[0];
  if (!first) return null;
  if (first.campaignId) {
    const campaign = await repos.campaigns.get(first.campaignId);
    if (campaign) return { kind: 'chat', campaign, messages: unseen };
    // The campaign was deleted: no run can show this message, so do not let it block the queue.
    await repos.messages.markSeen(unseen.filter((m) => m.campaignId === first.campaignId).map((m) => m.id));
    return chatWork(env, campaigns, ready);
  }
  const campaign = ready[0] ?? campaigns[0];
  return campaign ? { kind: 'chat', campaign, messages: unseen } : null;
}

interface Candidate {
  at: number;
  label: string;
}

/** Idle or waiting for the owner, until the earliest scheduled piece of work. */
async function rest(env: CycleEnv, campaigns: Campaign[], ready: Campaign[], settings: AppSettings): Promise<Rest> {
  const { repos } = env.deps;
  const now = env.now();
  const t = now.getTime();
  const memo = env.memo;
  const candidates: Candidate[] = [];
  const add = (at: number, label: string) => {
    if (at > t) candidates.push({ at, label });
  };

  for (const c of campaigns) if (!c.onboardedAt) add(memo.onboardRetryAt(c.id), `onboarding of "${c.name}"`);
  if ((await repos.messages.unseenByAgent()).length > 0) add(memo.until('chat'), 'answering your message');

  let todo = 0;
  let blocked = 0;
  for (const c of ready) {
    const counts = await repos.tasks.counts(c.id);
    todo += counts.todo;
    blocked += counts.blocked;
    const next = await repos.tasks.nextScheduled(c.id);
    if (next) add(Date.parse(next), 'a scheduled task');
    add(Math.max(reviewSince(c).getTime() + settings.review.everyHours * HOUR_MS, memo.until(`review:${c.id}`)), `the strategy review of "${c.name}"`);
    if (settings.learning.enabled) {
      add(Math.max(learnSince(c).getTime() + settings.learning.everyHours * HOUR_MS, memo.until(`learn:${c.id}`)), `a learning sprint for "${c.name}"`);
    }
    if (counts.todo + counts.in_progress === 0) add((memo.lastPlanAt.get(c.id) ?? 0) + PLAN_INTERVAL_MS, `planning new tasks for "${c.name}"`);
  }

  const next = candidates.sort((a, b) => a.at - b.at)[0] ?? null;
  const wakeAt = next ? new Date(next.at) : null;
  const upcoming = next ? ` Next: ${next.label} at ${when(new Date(next.at), now)}.` : '';
  if (todo === 0 && blocked > 0) {
    return {
      kind: 'rest',
      phase: 'waiting_human',
      detail: `${blocked} ${blocked === 1 ? 'task needs' : 'tasks need'} your answer or approval.${upcoming}`,
      wakeAt,
    };
  }
  return { kind: 'rest', phase: 'idle', detail: `Nothing to do right now.${upcoming}`, wakeAt };
}
