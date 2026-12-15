import type { Campaign, Task } from '../../../shared/types';
import { BudgetExceededError } from '../../util/errors';
import { errorMessage, isAbortError, truncate } from '../../util/misc';
import { addDefaultTasks, fallbackBrief } from './defaults';
import {
  type AgentRunReport,
  type CycleEnv,
  emitLog,
  MINUTE_MS,
  ONBOARD_GROUPS,
  ONBOARD_STEPS,
  type OnboardingState,
  oneLine,
  when,
} from './env';

/** After this many failed attempts the campaign starts with a minimal brief and the default tasks. */
export const MAX_ONBOARD_FAILURES = 3;
const RETRY_BASE_MS = 5 * MINUTE_MS;
const RETRY_AFTER_OWNER_STOP_MS = 15 * MINUTE_MS;

/** Brief → onboarding run → onboardedAt. Never throws for model/run failures; those are retried with backoff. */
export async function runOnboarding(env: CycleEnv, campaign: Campaign): Promise<void> {
  const { deps } = env;
  const state = env.memo.onboarding.get(campaign.id) ?? { failures: 0, retryAt: 0, briefReady: false };
  env.memo.onboarding.set(campaign.id, state);

  let current = campaign;
  if (!state.briefReady) {
    try {
      const brief = await deps.ingest.buildBrief({ campaignId: campaign.id, runId: null }, campaign, { signal: env.signal });
      current = (await deps.repos.campaigns.update(campaign.id, { brief })) ?? { ...campaign, brief };
      state.briefReady = true;
      await emitLog(deps, `Product brief ready for "${campaign.name}"${brief.unknowns.length ? ` (${brief.unknowns.length} open questions)` : ''}`, 'success', campaign.id, {
        unknowns: brief.unknowns.length,
      });
    } catch (err) {
      if (env.signal.aborted || isAbortError(err)) return;
      if (err instanceof BudgetExceededError) {
        state.retryAt = env.now().getTime() + RETRY_BASE_MS;
        return;
      }
      await failed(env, current, state, `the product brief could not be built: ${errorMessage(err)}`);
      return;
    }
  }

  const before = await taskTotal(env, campaign.id);
  const open = await deps.repos.tasks.list({ campaignId: campaign.id, status: ['todo', 'in_progress', 'blocked'], limit: 30 });
  const report = await env.runAgent({
    campaign: current,
    task: null,
    kind: 'onboard',
    title: `Onboarding: ${campaign.name}`,
    objective: onboardingObjective(current, open, await fileCount(env, campaign.id)),
    toolGroups: ONBOARD_GROUPS,
    maxSteps: ONBOARD_STEPS,
  });
  await afterRun(env, current, state, report, before);
}

async function afterRun(env: CycleEnv, campaign: Campaign, state: OnboardingState, report: AgentRunReport, tasksBefore: number): Promise<void> {
  const { result, aborted } = report;
  const now = env.now().getTime();
  if (aborted === 'disabled' || aborted === 'shutdown') return;
  if (result.outcome === 'budget') {
    state.retryAt = now + RETRY_BASE_MS;
    return;
  }
  if (aborted === 'owner') {
    state.retryAt = now + RETRY_AFTER_OWNER_STOP_MS;
    await emitLog(env.deps, `Onboarding of "${campaign.name}" was stopped; it starts again at ${when(new Date(state.retryAt), env.now())}`, 'warn', campaign.id);
    return;
  }
  const fresh = (await env.deps.repos.campaigns.get(campaign.id)) ?? campaign;
  const created = (await taskTotal(env, campaign.id)) - tasksBefore;
  const wroteStrategy = fresh.strategy.trim().length > 0 && fresh.strategy.trim() !== campaign.strategy.trim();
  // A run that ended early but left a strategy or tasks behind is usable; the default tasks fill the gaps.
  if (result.outcome === 'done' || result.outcome === 'blocked' || created > 0 || wroteStrategy) {
    await complete(env, fresh, created);
    return;
  }
  const why = aborted === 'timeout' ? 'the onboarding run hit its time limit' : `the onboarding run ended (${result.outcome.replace(/_/g, ' ')}): ${result.summary}`;
  await failed(env, fresh, state, why);
}

async function complete(env: CycleEnv, campaign: Campaign, createdTasks: number): Promise<void> {
  const { deps } = env;
  const defaults = createdTasks > 0 ? [] : await addDefaultTasks(deps, campaign);
  await deps.repos.campaigns.update(campaign.id, { onboardedAt: env.now() });
  env.memo.onboarding.delete(campaign.id);
  const tasks = createdTasks > 0 ? `${createdTasks} new tasks` : `${defaults.length} default tasks`;
  await emitLog(deps, `"${campaign.name}" is onboarded: ${campaign.strategy.trim() ? 'strategy written' : 'no strategy yet'}, ${tasks}`, 'success', campaign.id, {
    createdTasks,
    defaultTasks: defaults.length,
  });
}

async function failed(env: CycleEnv, campaign: Campaign, state: OnboardingState, reason: string): Promise<void> {
  const { deps } = env;
  state.failures += 1;
  if (state.failures < MAX_ONBOARD_FAILURES) {
    state.retryAt = env.now().getTime() + RETRY_BASE_MS * 3 ** (state.failures - 1);
    await emitLog(
      deps,
      `Onboarding of "${campaign.name}" failed (attempt ${state.failures} of ${MAX_ONBOARD_FAILURES}); retrying at ${when(new Date(state.retryAt), env.now())}`,
      'warn',
      campaign.id,
      { reason: truncate(reason, 500) },
    );
    return;
  }

  // Do not block the campaign forever: start with what we have.
  const brief = campaign.brief ?? fallbackBrief(campaign, truncate(oneLine(reason), 200));
  // Tasks first, the onboarded mark last: a crash in between repeats this step instead of leaving an empty backlog.
  const updated = (await deps.repos.campaigns.update(campaign.id, { brief })) ?? { ...campaign, brief };
  const defaults = await addDefaultTasks(deps, updated);
  await deps.repos.campaigns.update(campaign.id, { onboardedAt: env.now() });
  env.memo.onboarding.delete(campaign.id);
  await emitLog(deps, `Onboarding of "${campaign.name}" did not complete after ${MAX_ONBOARD_FAILURES} attempts; starting with ${defaults.length} default tasks`, 'warn', campaign.id, {
    reason: truncate(reason, 500),
  });
  const content = [
    `I could not finish onboarding **${campaign.name}** (${truncate(oneLine(reason), 300)}).`,
    `I have started with a default plan of ${defaults.length} tasks and will refine the strategy as I go.`,
    'It would help if you added a website or a document describing the product, and told me who it is for and what it costs.',
  ].join('\n\n');
  const message = await deps.repos.messages.add({ campaignId: campaign.id, role: 'agent', content });
  await deps.bus.emit({ type: 'message', level: 'warn', campaignId: campaign.id, title: `Message: onboarding of "${campaign.name}" needs your input`, data: { message } });
}

async function taskTotal(env: CycleEnv, campaignId: string): Promise<number> {
  const counts = await env.deps.repos.tasks.counts(campaignId);
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

async function fileCount(env: CycleEnv, campaignId: string): Promise<number> {
  return (await env.deps.repos.files.list({ campaignId, kind: 'upload' })).length;
}

export function onboardingObjective(campaign: Campaign, openTasks: Task[], files: number): string {
  const unknowns = campaign.brief?.unknowns ?? [];
  const lines = [
    'Get this campaign ready to sell. Work through these steps in order:',
    '',
    '1. Research. Use web_search and fetch_url (deep_research once, if a broad question needs it) to learn who buys this, how they describe the problem, which competitors and alternatives they compare, and where they already look for solutions: communities, directories, marketplaces, search, social networks, newsletters. Save the key findings with save_memory (kind research or fact).',
    '2. Strategy. Write the go-to-market strategy with update_strategy: target segment, positioning and offer, the one or two channels to focus on first and why, a weekly cadence, the metrics to watch and targets for the first month.',
    '3. Tasks. Create the first 5-8 concrete tasks with add_task, prioritised. Foundations first: a landing page with a lead form (save_landing_page) and tracked links for it (create_tracked_link), then the work on the best one or two channels. Each description must be a complete brief: the goal, where, and what "done" looks like.',
    `4. Kickoff. Send the owner a short note with message_owner: the plan in a few lines and your questions${unknowns.length ? ', including the open questions below' : ''}.`,
    '',
    'Then finish with a summary of the strategy and the tasks you created.',
    '',
    '## Campaign facts',
    `- What counts as a sale: ${campaign.goal.trim() || '(not stated — ask the owner in the kickoff note)'}`,
    `- Call-to-action URL: ${campaign.ctaUrl ?? '(none yet)'}`,
    `- Website: ${campaign.sourceUrl ?? '(none)'}`,
    `- Documents from the owner: ${files ? `${files} (list_files, read_file)` : 'none'}`,
  ];
  if (unknowns.length) lines.push('', '## Open questions from the product brief', ...unknowns.slice(0, 10).map((u) => `- ${truncate(oneLine(u), 300)}`));
  if (openTasks.length) {
    lines.push('', '## Tasks already in the backlog (keep or adjust them; do not duplicate)', ...openTasks.slice(0, 20).map((t) => `- [${t.id}] ${t.status} · p${t.priority} · ${truncate(t.title, 150)}`));
  }
  return lines.join('\n');
}
