import type { Campaign, Memory } from '../../../shared/types';
import { truncate } from '../../util/misc';
import { formatMetrics } from '../tools/index';
import { type CycleEnv, ERROR_COOLDOWN_MS, interrupted, LEARN_GROUPS, LEARN_STEPS } from './env';

/** A learning sprint: study one knowledge gap and distil playbook memories. Sets lastLearnAt. */
export async function runLearning(env: CycleEnv, campaign: Campaign): Promise<void> {
  const { deps } = env;
  const [playbook, metrics] = await Promise.all([
    deps.repos.memories.list({ campaignId: campaign.id, kinds: ['playbook'], limit: 60 }),
    deps.repos.metrics.summary({ campaignId: campaign.id, days: 14 }),
  ]);
  const report = await env.runAgent({
    campaign,
    task: null,
    kind: 'learn',
    title: `Learning sprint: ${campaign.name}`,
    objective: learningObjective(playbook, formatMetrics(metrics)),
    toolGroups: LEARN_GROUPS,
    maxSteps: LEARN_STEPS,
  });
  if (interrupted(report)) return;
  if (report.result.outcome === 'error') {
    env.memo.setCooldown(`learn:${campaign.id}`, env.now().getTime() + ERROR_COOLDOWN_MS);
    return;
  }
  await deps.repos.campaigns.update(campaign.id, { lastLearnAt: env.now() });
}

export function learningObjective(playbook: Memory[], results: string): string {
  const own = playbook.filter((m) => m.campaignId !== null);
  const global = playbook.filter((m) => m.campaignId === null);
  const titles = (list: Memory[]) => list.slice(0, 30).map((m) => `- [${m.id}] ${truncate(m.title, 120)}`);
  return [
    'Learning sprint: get better at selling THIS product. No selling in this run.',
    '',
    '1. Pick the single most valuable knowledge gap for selling this product now, given the strategy, the results below and what the playbook lacks. Write the gap and your study plan with update_plan.',
    "2. Study strong sources on it with web_search, fetch_url, watch_youtube and deep_research (or the browser): well-known frameworks such as Alex Hormozi's $100M Offers and $100M Leads or Robert Cialdini's principles of influence, direct-response copywriting, channel-specific best practice from the platforms and experienced practitioners, and what successful competitors actually do.",
    '3. Distil 2-6 playbook memories with save_memory (kind playbook): in your own words, never copied text; each one actionable and specific to this product (how exactly to apply it here); name the author and title or the URL in source. Use recall first so you refine an existing entry instead of duplicating it.',
    'Finish with a summary of what you learned and how it should change the work.',
    '',
    '## Results so far (from get_metrics)',
    results,
    '',
    '## Playbook for this product',
    ...(own.length ? titles(own) : ['- (nothing product-specific yet)']),
    '',
    '## General playbook',
    ...(global.length ? titles(global) : ['- (empty)']),
  ].join('\n');
}
