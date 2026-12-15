import type { LiveClientMessage } from '../../shared/api';
import type { ActionResult } from './types';
import { perform, type ActEnv } from './act';
import { navigateAction } from './page-actions';
import type { BrowserSession, Tab } from './session';
import { settle } from './settle';
import { clamp, truncate } from '../util/misc';
import { normalizeUrl } from '../util/net';

type UrlCheck = (url: string) => Promise<string | null>;

const noTab = (session: BrowserSession, id: string): ActionResult => ({
  ok: false,
  message: `There is no tab "${truncate(String(id), 20)}". Open tabs: ${session.tabs.map((t) => t.id).join(', ')}.`,
});

export async function newTabAction(env: ActEnv, url: string | undefined, check: UrlCheck): Promise<ActionResult> {
  const tab = await env.session.openTab();
  if (!url) return { ok: true, message: `Opened a new blank tab ${tab.id}; it is now the active tab.` };
  const tabEnv: ActEnv = { ...env, tab, refs: null };
  const res = await perform(tabEnv, () => navigateAction(tabEnv, url, check));
  return { ...res, message: `Opened a new tab ${tab.id}. ${res.message}` };
}

export function switchTabAction(session: BrowserSession, id: string): ActionResult {
  const tab = session.get(id);
  if (!tab) return noTab(session, id);
  session.activate(tab);
  return { ok: true, message: `Switched to ${tab.id} (${truncate(tab.page.url(), 150)}). Look at the page before acting on it.` };
}

export async function closeTabAction(session: BrowserSession, id: string): Promise<ActionResult> {
  const tab = session.get(id);
  if (!tab) return noTab(session, id);
  await session.closeTab(tab);
  const active = await session.usableTab();
  return { ok: true, message: `Closed ${id}. The active tab is ${active.id} (${truncate(active.page.url(), 150)}).` };
}

/** Wait up to `seconds` (≤ 30) for the page to settle; at least a moment, so slow scripts can finish. */
export async function waitAction(env: ActEnv, seconds: number): Promise<ActionResult> {
  const { tab, notices } = env;
  const limitMs = clamp(Number.isFinite(seconds) ? seconds : 2, 0, 30) * 1000;
  const started = Date.now();
  const mark = notices.size;
  const urlBefore = tab.page.url();
  await new Promise((r) => setTimeout(r, Math.min(limitMs, 1_500)));
  const remaining = Math.max(0, limitMs - (Date.now() - started));
  const settled = remaining > 0 ? await settle(tab.page, tab.activity, tab.activity.navSeq, remaining) : { timedOut: false, navigated: false };
  const parts = [`Waited ${((Date.now() - started) / 1000).toFixed(1)}s`];
  if (tab.page.url() !== urlBefore) parts.push(`the page is now ${truncate(tab.page.url(), 150)}`);
  if (settled.timedOut || tab.activity.recentInflight() > 0) parts.push('it is still loading');
  return { ok: true, message: `${parts.join('; ')}.${notices.since(mark).map((n) => ` ${n}`).join('')}` };
}

/** The owner typed an address or used back/forward/reload in the live view. Addresses pass the same guard. */
export async function navMessage(
  tab: Tab,
  msg: Extract<LiveClientMessage, { type: 'nav' }>,
  check: UrlCheck,
  notice: (text: string) => void,
): Promise<void> {
  const opts = { waitUntil: 'commit' as const, timeout: 30_000 };
  if (msg.action === 'back') await tab.page.goBack(opts);
  else if (msg.action === 'forward') await tab.page.goForward(opts);
  else if (msg.action === 'reload') await tab.page.reload(opts);
  else {
    const url = normalizeUrl(String(msg.url ?? ''));
    if (!url) return;
    const refusal = await check(url);
    if (refusal) {
      notice(`The owner tried to open ${truncate(url, 150)}, which was refused: ${refusal}.`);
      return;
    }
    await tab.page.goto(url, opts);
  }
}

export async function tabMessage(session: BrowserSession, msg: Extract<LiveClientMessage, { type: 'tab' }>, check: UrlCheck): Promise<void> {
  if (msg.action === 'new') {
    const tab = await session.openTab();
    const url = msg.url ? normalizeUrl(msg.url) : null;
    if (url && !(await check(url))) await tab.page.goto(url, { waitUntil: 'commit', timeout: 30_000 });
    return;
  }
  const tab = msg.id ? session.get(msg.id) : undefined;
  if (!tab) return;
  if (msg.action === 'switch') session.activate(tab);
  else {
    await session.closeTab(tab);
    await session.usableTab();
  }
}
