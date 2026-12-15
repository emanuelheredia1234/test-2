import type { HelpRequest } from '../../../shared/types';
import type { Deps } from '../../deps';
import { Mutex } from '../../util/misc';
import type { ToolContext, ToolOutcome } from '../types';
import { isApproval, parkedOutcome, requestHelp } from './human';
import { clip, currentStep, fail, money, ok } from './shared';

/** kv `spend:<YYYY-MM>`: purchases approved under the owner's monthly spend allowance. */
export interface SpendLedger {
  usd: number;
  items: { amountUsd: number; description: string; campaignId: string; runId: string; at: string }[];
}

const ledgerLock = new Mutex();

export function spendKey(d: Date = new Date()): string {
  return `spend:${d.toISOString().slice(0, 7)}`;
}

/** The help title request_spend uses when it asks the owner; the amount is read back from it. */
const SPEND_TITLE = /^Approve spending \$([\d,]+(?:\.\d+)?)/;

/**
 * The spend approved for a task in its earlier runs since `since` (ms): an owner-approved request_spend among the task's
 * approved help requests, or a request_spend within the allowance recorded by one of the task's runs. The most recent
 * one wins; null when there is none.
 */
export async function carriedSpendUsd(deps: Deps, taskId: string, approvedHelp: HelpRequest[], since: number): Promise<number | null> {
  const found: { at: number; usd: number }[] = [];
  for (const h of approvedHelp) {
    const m = h.kind === 'payment' ? SPEND_TITLE.exec(h.title) : null;
    if (m) found.push({ at: Date.parse(h.resolvedAt ?? h.createdAt), usd: Number(m[1]!.replace(/,/g, '')) });
  }
  const runIds = new Set((await deps.repos.runs.list({ taskId, limit: 100 })).map((r) => r.id));
  const ledger = await deps.repos.kv.get<SpendLedger>(spendKey());
  for (const item of ledger?.items ?? []) {
    const at = Date.parse(item.at);
    if (runIds.has(item.runId) && at >= since) found.push({ at, usd: item.amountUsd });
  }
  const latest = found.filter((f) => Number.isFinite(f.usd) && f.usd > 0).sort((a, b) => b.at - a.at)[0];
  return latest ? latest.usd : null;
}

/**
 * Approve a purchase within the monthly allowance, or ask the owner (like ask_owner kind "payment", waiting here).
 * An approval sets `flags.spendApproved` (the guard unblocks purchase buttons) and `flags.spendApprovedUsd` (the guard
 * refuses purchase buttons that show a clearly higher price); an owner approval also counts as an explicit approval
 * for the autonomy guard.
 */
export async function requestSpend(ctx: ToolContext, amountUsd: number, description: string): Promise<ToolOutcome> {
  if (!(amountUsd > 0) || amountUsd > 1_000_000) return fail('amount_usd must be a positive amount in USD.');
  const what = description.trim().slice(0, 1000);
  if (!what) return fail('Describe what you want to buy and why.');
  const { settings, repos } = ctx.deps;
  const allowance = (await settings.get()).spendAllowanceUsd;

  const approvedHere = await ledgerLock.run(async () => {
    const key = spendKey();
    const ledger = (await repos.kv.get<SpendLedger>(key)) ?? { usd: 0, items: [] };
    if (ledger.usd + amountUsd > allowance + 1e-9) return null;
    const next: SpendLedger = {
      usd: Math.round((ledger.usd + amountUsd) * 100) / 100,
      items: [...ledger.items, { amountUsd, description: what, campaignId: ctx.campaign.id, runId: ctx.run.id, at: new Date().toISOString() }],
    };
    await repos.kv.set(key, next);
    return next;
  });

  if (approvedHere) {
    ctx.state.flags.spendApproved = true;
    ctx.state.flags.spendApprovedUsd = amountUsd;
    await ctx.log(`Spend approved within the allowance: ${money(amountUsd)} — ${clip(what, 120)}`, 'warn', { amountUsd });
    return ok(
      `Approved within the monthly allowance: ${money(amountUsd)} for "${clip(what, 200)}". ${money(Math.max(0, allowance - approvedHere.usd))} of ${money(allowance)} left this month. You may complete this purchase now; card details, if asked for, are entered by the owner (ask_owner kind "payment").`,
    );
  }

  const r = await requestHelp(ctx, {
    kind: 'payment',
    title: `Approve spending ${money(amountUsd)}: ${clip(what, 120)}`,
    detail: `${what}\n\nThis is above the remaining monthly spend allowance (${money(allowance)} per month).`,
    options: ['Approve', 'Decline'],
    wait: true,
  });
  if (r.status === 'parked' || r.status === 'timeout') return parkedOutcome(r.help, r.status === 'timeout');
  if (r.status === 'resolved' && isApproval(r.help.response)) {
    ctx.state.flags.spendApproved = true;
    ctx.state.flags.spendApprovedUsd = amountUsd;
    ctx.state.flags.approvedAtStep = currentStep(ctx);
    return ok(`The owner approved spending ${money(amountUsd)}${r.help.response && !/^approve$/i.test(r.help.response.trim()) ? ` ("${clip(r.help.response, 300)}")` : ''}. You may complete this purchase now.`);
  }
  const said = r.status === 'resolved' && r.help.response ? ` The owner said: "${clip(r.help.response, 300)}".` : '';
  return fail(`The owner did not approve spending ${money(amountUsd)}.${said} Do not buy it; find a free alternative or continue without it.`);
}
