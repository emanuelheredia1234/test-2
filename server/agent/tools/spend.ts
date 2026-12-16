import type { HelpAction, HelpRequest } from '../../../shared/types';
import type { Deps } from '../../deps';
import { Mutex } from '../../util/misc';
import { addGrant, describeGrant, GRANT_TTL_HOURS, type Grant, grantForAnswer, normalizeSite } from '../grants';
import type { ToolContext, ToolOutcome } from '../types';
import { parkedOutcome, requestHelp } from './human';
import { clip, fail, money, ok } from './shared';

/** kv `spend:<YYYY-MM>`: purchases approved this month, within the owner's allowance or by the owner above it. */
export interface SpendLedger {
  usd: number;
  items: {
    amountUsd: number;
    description: string;
    campaignId: string;
    runId: string;
    at: string;
    /** Who approved it: the monthly allowance or the owner (above the allowance, or in a mode that always asks). */
    approvedBy?: 'allowance' | 'owner';
    site?: string;
  }[];
}

const ledgerLock = new Mutex();

export function spendKey(d: Date = new Date()): string {
  return `spend:${d.toISOString().slice(0, 7)}`;
}

/** Add an approved purchase to this month's ledger; with `allowance`, only when it still fits (null otherwise). */
async function recordSpend(deps: Pick<Deps, 'repos'>, item: SpendLedger['items'][number], allowance: number | null): Promise<SpendLedger | null> {
  return ledgerLock.run(async () => {
    const key = spendKey();
    const ledger = (await deps.repos.kv.get<SpendLedger>(key)) ?? { usd: 0, items: [] };
    if (allowance !== null && ledger.usd + item.amountUsd > allowance + 1e-9) return null;
    const next: SpendLedger = { usd: Math.round((ledger.usd + item.amountUsd) * 100) / 100, items: [...ledger.items, item] };
    await deps.repos.kv.set(key, next);
    return next;
  });
}

/** The help title request_spend uses when it asks the owner; the USD amount is read back from it. */
const SPEND_TITLE = /^Approve spending \$([\d,]+(?:\.\d+)?)/;

/**
 * A spend the owner approved after the run that asked had ended (the task's next run picks the grant up): record it
 * in the ledger like one approved in-run.
 */
export async function recordLateSpendApproval(deps: Pick<Deps, 'repos'>, help: HelpRequest, runId: string): Promise<void> {
  if (help.action?.kind !== 'purchase' || !help.campaignId) return;
  const fromTitle = SPEND_TITLE.exec(help.title);
  const amountUsd = fromTitle ? Number(fromTitle[1]!.replace(/,/g, '')) : (help.action.currency ?? 'USD') === 'USD' ? (help.action.amount ?? 0) : 0;
  if (!(amountUsd > 0)) return;
  const description = help.detail.split('\n\n')[0] || help.title;
  await recordSpend(
    deps,
    { amountUsd, description: description.slice(0, 1000), campaignId: help.campaignId, runId: help.runId ?? runId, at: help.resolvedAt ?? new Date().toISOString(), approvedBy: 'owner', site: help.action.site },
    null,
  );
}

export interface SpendRequest {
  amountUsd: number;
  description: string;
  /** Vendor site; default: the current page's site. */
  site?: string;
  /** The price as the vendor shows it, when not in USD. */
  price?: number;
  currency?: string;
}

/**
 * Approve one purchase: within the monthly allowance (full autonomy only), else by asking the owner (like ask_owner
 * kind "payment", waiting here). Either way the result is a purchase grant bound to the vendor site and the amount,
 * for one purchase, and the spend is written to the ledger.
 */
export async function requestSpend(ctx: ToolContext, req: SpendRequest): Promise<ToolOutcome> {
  const amountUsd = req.amountUsd;
  if (!(amountUsd > 0) || amountUsd > 1_000_000) return fail('amount_usd must be a positive amount in USD.');
  const what = req.description.trim().slice(0, 1000);
  if (!what) return fail('Describe what you want to buy and why.');
  const site = normalizeSite('purchase', req.site?.trim() || (ctx.deps.browser.status().url ?? ''));
  if (!site) return fail('Give site: the host name of the vendor where you will pay, e.g. "ads.example.com" (or open its checkout page first).');
  const currency = (req.currency ?? 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return fail('currency must be a three-letter code such as "USD" or "EUR".');
  if (currency !== 'USD' && !(typeof req.price === 'number' && req.price > 0)) return fail(`Give price: the amount in ${currency} as the vendor shows it.`);
  const amount = currency === 'USD' ? amountUsd : req.price!;
  const action: HelpAction = { kind: 'purchase', site, summary: '', amount, currency };
  action.summary = describeGrant(action);
  const current = await ctx.deps.settings.get();
  const allowance = current.spendAllowanceUsd;
  const item = { amountUsd, description: what, campaignId: ctx.campaign.id, runId: ctx.run.id, at: new Date().toISOString(), site };

  // Outside full autonomy every purchase goes to the owner, within the allowance too.
  const approvedHere = current.autonomy === 'full' ? await recordSpend(ctx.deps, { ...item, approvedBy: 'allowance' }, allowance) : null;
  if (approvedHere) {
    const grant: Grant = {
      id: `allowance:${ctx.run.id}:${approvedHere.items.length}`,
      kind: 'purchase',
      site,
      usesLeft: 1,
      expiresAt: new Date(Date.now() + GRANT_TTL_HOURS * 3_600_000).toISOString(),
      summary: action.summary,
      amount,
      currency,
      amountUsd,
    };
    await addGrant(ctx.deps, ctx.task?.id ?? null, ctx.state, grant);
    await ctx.log(`Spend approved within the allowance: ${money(amountUsd)} on ${site} — ${clip(what, 120)}`, 'warn', { amountUsd, site });
    return ok(
      `Approved within the monthly allowance: ${money(amountUsd)} for "${clip(what, 200)}". ${money(Math.max(0, allowance - approvedHere.usd))} of ${money(allowance)} left this month. You may now ${action.summary}; a purchase button that shows a higher price stays blocked. Card details, if asked for, are entered by the owner (ask_owner kind "payment").`,
    );
  }

  const why =
    current.autonomy === 'full'
      ? `This is above the remaining monthly spend allowance (${money(allowance)} per month).`
      : `In ${current.autonomy} mode every purchase needs your approval.`;
  const r = await requestHelp(ctx, {
    kind: 'payment',
    title: `Approve spending ${money(amountUsd)}: ${clip(what, 120)}`,
    detail: `${what}\n\n${why}`,
    options: ['Approve', 'Decline'],
    wait: true,
    action,
  });
  if (r.status === 'parked' || r.status === 'timeout') return parkedOutcome(r.help, r.status === 'timeout');
  const grant = r.status === 'resolved' ? grantForAnswer(r.help) : null;
  if (grant) {
    await addGrant(ctx.deps, ctx.task?.id ?? null, ctx.state, { ...grant, amountUsd });
    await recordSpend(ctx.deps, { ...item, approvedBy: 'owner' }, null);
    await ctx.log(`Spend approved by the owner: ${money(amountUsd)} on ${site} — ${clip(what, 120)}`, 'warn', { amountUsd, site });
    return ok(
      `The owner approved spending ${money(amountUsd)}${r.help.response && !/^approve$/i.test(r.help.response.trim()) ? ` ("${clip(r.help.response, 300)}")` : ''}. You may now ${action.summary}; a purchase button that shows a higher price stays blocked.`,
    );
  }
  const said = r.status === 'resolved' && r.help.response ? ` The owner said: "${clip(r.help.response, 300)}".` : '';
  return fail(`The owner did not approve spending ${money(amountUsd)}.${said} Do not buy it; find a free alternative or continue without it.`);
}
