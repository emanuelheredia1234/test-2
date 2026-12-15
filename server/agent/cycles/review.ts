import type { Campaign, Conversion, Lead, Task } from '../../../shared/types';
import type { Deps } from '../../deps';
import { truncate } from '../../util/misc';
import { formatMetrics } from '../tools/index';
import { type CycleEnv, ERROR_COOLDOWN_MS, interrupted, oneLine, PLAN_STEPS, REVIEW_GROUPS, REVIEW_STEPS, stamp } from './env';

export interface Activity {
  done: Task[];
  failed: Task[];
  cancelled: Task[];
  leads: Lead[];
  conversions: Conversion[];
}

const after = (iso: string | null, since: Date) => iso !== null && Date.parse(iso) > since.getTime();

/** What happened in a campaign since `since`: finished tasks, new leads and recorded sales. */
export async function activitySince(deps: Pick<Deps, 'repos'>, campaignId: string, since: Date): Promise<Activity> {
  const { repos } = deps;
  const [tasks, leads, conversions] = await Promise.all([
    repos.tasks.list({ campaignId, status: ['done', 'failed', 'cancelled'], limit: 300 }),
    repos.leads.list({ campaignId, limit: 1000 }),
    repos.conversions.list({ campaignId, limit: 1000 }),
  ]);
  const finished = tasks.filter((t) => after(t.finishedAt ?? t.updatedAt, since));
  return {
    done: finished.filter((t) => t.status === 'done'),
    failed: finished.filter((t) => t.status === 'failed'),
    cancelled: finished.filter((t) => t.status === 'cancelled'),
    leads: leads.filter((l) => after(l.createdAt, since)),
    conversions: conversions.filter((c) => after(c.createdAt, since)),
  };
}

export function hasActivity(a: Activity): boolean {
  return a.done.length + a.failed.length + a.leads.length + a.conversions.length > 0;
}

/**
 * `full`: the periodic strategy review (sets lastReviewAt).
 * `plan`: the shortened review that refills an empty backlog (at most once per hour, tracked by the scheduler).
 */
export async function runReview(env: CycleEnv, campaign: Campaign, since: Date, mode: 'full' | 'plan'): Promise<void> {
  const { deps } = env;
  if (mode === 'plan') env.memo.lastPlanAt.set(campaign.id, env.now().getTime());
  const [activity, metrics, open] = await Promise.all([
    activitySince(deps, campaign.id, since),
    deps.repos.metrics.summary({ campaignId: campaign.id, days: 7 }),
    deps.repos.tasks.list({ campaignId: campaign.id, status: ['todo', 'in_progress', 'blocked'], limit: 40 }),
  ]);
  const results = formatMetrics(metrics);
  const report = await env.runAgent({
    campaign,
    task: null,
    kind: 'review',
    title: mode === 'full' ? `Strategy review: ${campaign.name}` : `Plan the next tasks: ${campaign.name}`,
    objective: mode === 'full' ? reviewObjective(since, activity, results, open) : planObjective(activity, results, open),
    toolGroups: REVIEW_GROUPS,
    maxSteps: mode === 'full' ? REVIEW_STEPS : PLAN_STEPS,
  });
  if (mode === 'plan' || interrupted(report)) return;
  if (report.result.outcome === 'error') {
    env.memo.setCooldown(`review:${campaign.id}`, env.now().getTime() + ERROR_COOLDOWN_MS);
    return;
  }
  await deps.repos.campaigns.update(campaign.id, { lastReviewAt: env.now() });
}

function taskLines(tasks: Task[], max = 12): string[] {
  const lines = tasks.slice(0, max).map((t) => {
    const outcome = t.result ?? t.blockedReason;
    return `- [${t.id}] ${truncate(t.title, 150)}${outcome ? ` → ${truncate(oneLine(outcome), 300)}` : ''}`;
  });
  if (tasks.length > max) lines.push(`- …and ${tasks.length - max} more (list_tasks status "all")`);
  return lines;
}

function openLines(open: Task[]): string[] {
  if (open.length === 0) return ['(empty)'];
  return open.slice(0, 25).map((t) => `- [${t.id}] ${t.status} · p${t.priority} · ${truncate(t.title, 150)}`);
}

function countBy<T>(items: T[], key: (item: T) => string): string {
  const counts = new Map<string, number>();
  for (const i of items) counts.set(key(i), (counts.get(key(i)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ');
}

/** Lead and sale counts only: lead contents are untrusted visitor text and stay out of the objective. */
function salesLines(a: Activity): string[] {
  const revenue = a.conversions.reduce((sum, c) => sum + (c.amount ?? 0), 0);
  return [
    `- New leads: ${a.leads.length}${a.leads.length ? ` (by source: ${countBy(a.leads, (l) => l.source || 'direct')}; by status: ${countBy(a.leads, (l) => l.status)})` : ''}`,
    `- Sales recorded: ${a.conversions.length}${a.conversions.length ? ` (revenue ${revenue.toFixed(2)}; by source: ${countBy(a.conversions, (c) => c.source || 'manual')})` : ''}`,
  ];
}

export function reviewObjective(since: Date, a: Activity, results: string, open: Task[]): string {
  return [
    `Review how the campaign has done since the last review (${stamp(since)}) and steer it.`,
    '',
    '## Results (from get_metrics)',
    results,
    '',
    '## Since the last review',
    ...salesLines(a),
    `Tasks done (${a.done.length}):`,
    ...(a.done.length ? taskLines(a.done) : ['- none']),
    `Tasks failed (${a.failed.length}):`,
    ...(a.failed.length ? taskLines(a.failed) : ['- none']),
    ...(a.cancelled.length ? [`Tasks cancelled (${a.cancelled.length}):`, ...taskLines(a.cancelled, 6)] : []),
    '',
    '## Open backlog',
    ...openLines(open),
    '',
    '## Do this',
    '1. Judge with numbers what works and what does not: compare channels, pages and links by clicks, leads and sales against the effort spent (get_metrics with other periods, list_leads for detail).',
    '2. Rewrite the strategy with update_strategy: keep and expand what works, drop what does not and say why, set the next experiments and their targets.',
    '3. Save 1-3 lessons with save_memory (kind lesson): what happened, the numbers, what to do differently.',
    '4. Bring the backlog in line with the new strategy: add_task for the next steps, update_task to re-prioritise or cancel tasks that no longer fit.',
    '5. Send the owner a short report with message_owner (under 150 words): the numbers, what you changed and why, anything you need from them.',
    'Then finish with a summary.',
  ].join('\n');
}

export function planObjective(a: Activity, results: string, open: Task[]): string {
  const finished = [...a.done, ...a.failed].sort((x, y) => Date.parse(y.updatedAt) - Date.parse(x.updatedAt));
  return [
    'The backlog has no tasks left to work on. Plan the next work so the campaign keeps moving.',
    '',
    '## Results (from get_metrics)',
    results,
    '',
    '## Recently finished tasks',
    ...(finished.length ? taskLines(finished, 10) : ['- none']),
    '',
    '## Still open (waiting for the owner or in progress)',
    ...openLines(open),
    '',
    '## Do this',
    '1. Check what exists and what is missing against the strategy (list_landing_pages, list_tracked_links, recall).',
    '2. Add 3-6 concrete tasks with add_task, prioritised, each with a complete brief. Foundations first if any are missing; otherwise the next steps on the channels that work, follow-ups on leads and on earlier posts, and one small experiment.',
    '3. Update the strategy with update_strategy only if the results clearly call for it.',
    'No owner report is needed. Then finish with a one-paragraph summary of the plan.',
  ].join('\n');
}
