import type { HelpAction, HelpRequest } from '../../shared/types';
import type { Deps } from '../deps';
import { dayKey, Mutex, slugify } from '../util/misc';
import { money } from './tools/shared';
import type { RunState } from './types';

/**
 * Owner approvals as specific, single-use grants, and the daily backstop on outbound posting.
 *
 * A grant comes from one approved help request (ask_owner kind "approval", or request_spend) or from a spend within
 * the allowance. It allows one kind of action (sign up, post, purchase, publish a page, make a file public) on one
 * site, `usesLeft` times (normally once), until it expires. The guard allows a guarded action only with a matching
 * unused grant and the executor uses it up once the action has run. Grants live in the run state; those of a task
 * are also kept in kv `grants:<taskId>` (used ones too, until they expire) so that a later run of the task gets the
 * unused ones back — and nothing else.
 */

/** A grant expires this long after the owner approved it (or the allowance did). */
export const GRANT_TTL_HOURS = 24;
/** The most actions one approval may cover ("times"). */
export const MAX_GRANT_TIMES = 5;

/**
 * Daily backstop against runaway posting (product rule: no bulk unsolicited messaging), counted per UTC day over
 * every campaign: publishing and messaging actions (post, reply, comment, send, invite, follow, submit…) per site and
 * in total. Honest marketing work rarely needs more than a handful of posts or one-to-one messages per site per day
 * (LinkedIn's own guidance for invitations is around 20 a day; Reddit and most forums rate-limit new accounts far
 * below that), and a whole day across several channels stays well under 60. A loop that tries to message a list
 * stops at 20 on that site.
 */
export const MAX_POSTS_PER_SITE_PER_DAY = 20;
export const MAX_POSTS_PER_DAY = 60;

export type GrantKind = HelpAction['kind'];

export interface Grant {
  /** The approving help request's id, or "allowance:<runId>:<n>" for a spend within the allowance. */
  id: string;
  kind: GrantKind;
  /** Bare host for browser actions, the page slug for publish_page, the file name for public_file. */
  site: string;
  usesLeft: number;
  expiresAt: string;
  summary: string;
  /** purchase: the most a purchase may cost, in `currency`; `amountUsd` is what the allowance and ledger count. */
  amount?: number;
  currency?: string;
  amountUsd?: number;
}

const grantsLock = new Mutex();

/** An owner reply that approves what was asked ("Approve", "yes", "ok, go ahead"...). */
export function isApproval(response: string | null): boolean {
  if (!response) return false;
  const r = response.trim().toLowerCase();
  if (/^(no|nope|don'?t|do not|decline|declined|reject|rejected|deny|denied|stop|cancel)\b/.test(r)) return false;
  return /^(approve|approved|yes|yep|yeah|y|ok|okay|sure|go|go ahead|do it|confirm|confirmed|accept|accepted|fine|agreed|lgtm)\b/.test(r) || r.startsWith('\u{1F44D}');
}

/**
 * "https://www.Reddit.com/r/x" or "reddit.com" → "reddit.com"; a non-default port stays part of the site
 * ("127.0.0.1:8080"), since another port is another site. '' when it is not a host name.
 */
export function siteHost(input: string): string {
  const raw = input.trim().toLowerCase();
  if (!raw) return '';
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`);
    const host = u.hostname.replace(/^www\./, '');
    if (!/^[a-z0-9.-]+$/.test(host) || !/[a-z0-9]/.test(host)) return '';
    return u.port ? `${host}:${u.port}` : host;
  } catch {
    return '';
  }
}

/** The bare host of a page URL ('' for about:blank and the like). */
export function pageHost(url: string | null | undefined): string {
  if (!url || !/^https?:/i.test(url)) return '';
  return siteHost(url);
}

/** How a grant's site is written for its kind: host, slug or file name. */
export function normalizeSite(kind: GrantKind, site: string): string {
  if (kind === 'publish_page') return slugify(site);
  if (kind === 'public_file') return site.trim().toLowerCase().slice(0, 200);
  if (kind === 'more_posts' && /^(all|\*|everywhere|all sites)$/i.test(site.trim())) return '*';
  return siteHost(site);
}

/** The owner-facing line: "post on reddit.com", "buy for up to $49 on shop.example (once)". */
export function describeGrant(a: Pick<HelpAction, 'kind' | 'site' | 'times' | 'amount' | 'currency'>): string {
  const times = a.times && a.times > 1 ? ` (up to ${a.times} times)` : '';
  switch (a.kind) {
    case 'signup':
      return `create an account on ${a.site}${times}`;
    case 'post':
      return `post or send on ${a.site}${times}`;
    case 'purchase':
      return `buy for up to ${money(a.amount ?? 0, a.currency ?? 'USD')} on ${a.site} (one purchase)`;
    case 'publish_page':
      return `publish the landing page "${a.site}"`;
    case 'public_file':
      return `make the file "${a.site}" public`;
    case 'more_posts':
      return a.site === '*'
        ? `allow ${MAX_POSTS_PER_DAY} more posts and messages today (all sites)`
        : `allow ${MAX_POSTS_PER_SITE_PER_DAY} more posts and messages on ${a.site} today`;
  }
}

export function grantFromAction(id: string, action: HelpAction, approvedAt: number): Grant {
  return {
    id,
    kind: action.kind,
    site: action.site,
    usesLeft: Math.max(1, Math.min(MAX_GRANT_TIMES, Math.round(action.times ?? 1))),
    expiresAt: new Date(approvedAt + GRANT_TTL_HOURS * 3_600_000).toISOString(),
    summary: action.summary,
    ...(action.kind === 'purchase' ? { amount: action.amount, currency: action.currency ?? 'USD' } : {}),
  };
}

function isGrant(g: unknown): g is Grant {
  const x = g as Grant;
  return !!x && typeof x.id === 'string' && typeof x.kind === 'string' && typeof x.site === 'string' && typeof x.usesLeft === 'number' && typeof x.expiresAt === 'string';
}

/** The run's grants (state.flags.grants), as stored. */
export function grantsOf(state: RunState): Grant[] {
  const raw = state.flags.grants;
  return Array.isArray(raw) ? raw.filter(isGrant) : [];
}

/** Unused, unexpired grants of `kind` for `site`. */
export function liveGrants(state: RunState, kind: GrantKind, site: string, now = Date.now()): Grant[] {
  if (!site) return [];
  return grantsOf(state).filter((g) => g.kind === kind && g.site === site && g.usesLeft > 0 && Date.parse(g.expiresAt) > now);
}

/** Every unused, unexpired grant of the run (for the step reminder). */
export function openGrants(state: RunState, now = Date.now()): Grant[] {
  return grantsOf(state).filter((g) => g.usesLeft > 0 && Date.parse(g.expiresAt) > now);
}

const taskKey = (taskId: string) => `grants:${taskId}`;

async function updateTaskGrants(deps: Pick<Deps, 'repos'>, taskId: string, fn: (list: Grant[]) => Grant[]): Promise<void> {
  await grantsLock.run(async () => {
    const stored = ((await deps.repos.kv.get<unknown[]>(taskKey(taskId))) ?? []).filter(isGrant);
    // Expired grants are dropped a day after they expire; until then they keep their help request from being re-granted.
    const keep = Date.now() - 24 * 3_600_000;
    await deps.repos.kv.set(taskKey(taskId), fn(stored).filter((g) => Date.parse(g.expiresAt) > keep).slice(-200));
  });
}

/** Record a new grant for this run (and its task, so a later run of the task can still use it). */
export async function addGrant(deps: Pick<Deps, 'repos'>, taskId: string | null, state: RunState, grant: Grant): Promise<void> {
  state.flags.grants = [...grantsOf(state).filter((g) => g.id !== grant.id), grant];
  if (taskId) await updateTaskGrants(deps, taskId, (list) => [...list.filter((g) => g.id !== grant.id), grant]);
}

/** Use one action of a grant up (in the run and in the task's record). */
export async function consumeGrant(deps: Pick<Deps, 'repos'>, taskId: string | null, state: RunState, id: string): Promise<void> {
  const dec = (g: Grant) => (g.id === id ? { ...g, usesLeft: Math.max(0, g.usesLeft - 1) } : g);
  state.flags.grants = grantsOf(state).map(dec);
  if (taskId) await updateTaskGrants(deps, taskId, (list) => list.map(dec));
}

/**
 * Grants a new run of `taskId` starts with: the task's unused, unexpired grants, plus grants for approvals the owner
 * gave after the run that asked had ended (approved help requests of the task that carry an action and have no
 * grant yet). A "more_posts" approval lifts today's limit once instead.
 */
export async function loadTaskGrants(
  deps: Pick<Deps, 'repos'>,
  campaignId: string,
  taskId: string,
  now = Date.now(),
): Promise<{ grants: Grant[]; approvedLater: HelpRequest[] }> {
  const since = now - GRANT_TTL_HOURS * 3_600_000;
  const answered = (await deps.repos.help.list({ status: 'resolved', campaignId, limit: 200 })).filter(
    (h) => h.taskId === taskId && h.action && Date.parse(h.resolvedAt ?? h.createdAt) >= since && isApproval(h.response),
  );
  const stored = ((await deps.repos.kv.get<unknown[]>(taskKey(taskId))) ?? []).filter(isGrant);
  const known = new Set(stored.map((g) => g.id));
  const fresh: Grant[] = [];
  const approvedLater: HelpRequest[] = [];
  for (const h of answered) {
    if (known.has(h.id)) continue;
    const at = Date.parse(h.resolvedAt ?? h.createdAt);
    const grant = grantFromAction(h.id, h.action!, at);
    if (grant.kind === 'more_posts') {
      if (dayKey(new Date(at)) === dayKey(new Date(now))) await liftDailyLimit(deps, grant.site);
      grant.usesLeft = 0;
    }
    fresh.push(grant);
    approvedLater.push(h);
  }
  if (fresh.length > 0) await updateTaskGrants(deps, taskId, (list) => [...list, ...fresh.filter((f) => !list.some((g) => g.id === f.id))]);
  return { grants: [...stored, ...fresh].filter((g) => g.usesLeft > 0 && Date.parse(g.expiresAt) > now), approvedLater };
}

/** Help requests answered "Approve" that carry an action, as grants (used by ask_owner and request_spend in-run). */
export function grantForAnswer(help: HelpRequest): Grant | null {
  if (!help.action || !isApproval(help.response)) return null;
  return grantFromAction(help.id, help.action, Date.parse(help.resolvedAt ?? new Date().toISOString()));
}

// ───────────────────────────────────────────────────────────── outbound posting: known sites and the daily limit

/** kv `outbound:<YYYY-MM-DD>`: publishing/messaging actions of the day, and the owner's lifts of the limit. */
export interface OutboundDay {
  total: number;
  hosts: Record<string, number>;
  /** Extra allowance granted by the owner today, per host ('*' = overall). */
  lifts: Record<string, number>;
}

/** What the guard needs to know about outbound posting. */
export interface OutboundView {
  /** Hosts this campaign has published on, or where the owner approved publishing. */
  known: string[];
  day: OutboundDay;
}

const outboundLock = new Mutex();
const dayKeyOf = (now = new Date()) => `outbound:${dayKey(now)}`;
const knownKey = (campaignId: string) => `outbound:known:${campaignId}`;
const emptyDay = (): OutboundDay => ({ total: 0, hosts: {}, lifts: {} });

export async function loadOutbound(deps: Pick<Deps, 'repos'>, campaignId: string): Promise<OutboundView> {
  const [day, known] = await Promise.all([deps.repos.kv.get<OutboundDay>(dayKeyOf()), deps.repos.kv.get<string[]>(knownKey(campaignId))]);
  return { known: Array.isArray(known) ? known : [], day: { ...emptyDay(), ...(day ?? {}) } };
}

export function siteLimit(day: OutboundDay, host: string): number {
  return MAX_POSTS_PER_SITE_PER_DAY + (day.lifts[host] ?? 0);
}

export function totalLimit(day: OutboundDay): number {
  return MAX_POSTS_PER_DAY + (day.lifts['*'] ?? 0);
}

/** A publishing/messaging action on `host` went through: count it and remember the host for this campaign. */
export async function recordOutbound(deps: Pick<Deps, 'repos'>, campaignId: string, host: string, view?: OutboundView): Promise<void> {
  await outboundLock.run(async () => {
    const key = dayKeyOf();
    const day = { ...emptyDay(), ...((await deps.repos.kv.get<OutboundDay>(key)) ?? {}) };
    day.total += 1;
    day.hosts = { ...day.hosts, [host]: (day.hosts[host] ?? 0) + 1 };
    await deps.repos.kv.set(key, day);
    const known = (await deps.repos.kv.get<string[]>(knownKey(campaignId))) ?? [];
    if (!known.includes(host)) await deps.repos.kv.set(knownKey(campaignId), [...known, host].slice(-1000));
    if (view) {
      view.day = day;
      if (!view.known.includes(host)) view.known = [...view.known, host];
    }
  });
}

/** The owner lifted today's limit for `host` ('*' = overall): one more day's worth of actions. */
export async function liftDailyLimit(deps: Pick<Deps, 'repos'>, host: string): Promise<void> {
  await outboundLock.run(async () => {
    const key = dayKeyOf();
    const day = { ...emptyDay(), ...((await deps.repos.kv.get<OutboundDay>(key)) ?? {}) };
    const lifts = { ...day.lifts };
    if (host === '*') lifts['*'] = (lifts['*'] ?? 0) + MAX_POSTS_PER_DAY;
    else {
      lifts[host] = (lifts[host] ?? 0) + MAX_POSTS_PER_SITE_PER_DAY;
      lifts['*'] = (lifts['*'] ?? 0) + MAX_POSTS_PER_SITE_PER_DAY;
    }
    await deps.repos.kv.set(key, { ...day, lifts });
  });
}
