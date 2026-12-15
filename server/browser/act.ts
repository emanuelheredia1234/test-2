import type { ElementHandle } from 'playwright-core';
import type { ActionResult, PageElement } from './types';
import type { ElementRef, SnapshotRefs } from './observe';
import { evaluateIn, pageSignature } from './page-probes';
import type { BrowserSession, Tab } from './session';
import { settle } from './settle';
import { errorMessage, truncate } from '../util/misc';

/** Things that happened in the browser since the last observation (shown to the model as notices). */
export class NoticeLog {
  private items: string[] = [];

  push(text: string): void {
    this.items.push(truncate(text, 400));
    if (this.items.length > 30) this.items.splice(0, this.items.length - 30);
  }

  get size(): number {
    return this.items.length;
  }

  since(mark: number): string[] {
    return this.items.slice(Math.min(mark, this.items.length));
  }

  drain(): string[] {
    const out = this.items;
    this.items = [];
    return out;
  }
}

export interface ActEnv {
  session: BrowserSession;
  tab: Tab;
  refs: SnapshotRefs | null;
  viewport: { width: number; height: number };
  notices: NoticeLog;
}

/** What an action function reports before the page-change summary is added. */
export type Outcome =
  | {
      ok: true;
      did: string;
      point?: { x: number; y: number };
      /** The URL the action meant to open; the summary then only mentions where the page really ended up. */
      target?: string;
    }
  | { ok: false; message: string; point?: { x: number; y: number } };

export interface PerformOptions {
  /** Bound for the network-quiet wait after the action (default ~3 s). */
  quietMs?: number;
  /** Compare a page fingerprint before and after, to say "nothing seemed to change" (clicks, keys, hovers). */
  detectNoChange?: boolean;
}

/** First line of a Playwright error without the "locator.click:" prefix and the call log. */
export function shortError(err: unknown): string {
  const first = errorMessage(err).split('\n')[0] ?? '';
  return truncate(first.replace(/^[\w.]+:\s*/, '').trim() || 'unknown error', 200);
}

export function describeElement(e: PageElement): string {
  const label = e.name || e.attrs.placeholder || e.attrs.href || '';
  return `[${e.index}] ${e.tag}${label ? ` "${truncate(label, 60)}"` : ''}`;
}

export interface Resolved {
  ref: ElementRef;
  handle: ElementHandle | null;
}

/** Find element `index` of the latest snapshot and a live handle to it (null when it left the DOM). */
export async function resolveElement(env: ActEnv, index: number): Promise<Resolved | string> {
  const refs = env.refs;
  if (!refs) return 'There is no snapshot yet: look at the page first, then use the element indexes it lists.';
  if (refs.tabId !== env.tab.id) {
    return `Element indexes refer to the last snapshot of ${refs.tabId}, but ${env.tab.id} is active now. Look at the page again first.`;
  }
  const ref = refs.elements.get(index);
  if (!ref) return `There is no element [${index}] in the latest snapshot (it lists [1]–[${refs.elements.size}]). Look at the page again.`;
  try {
    const js = await ref.frameRef.handle.evaluateHandle((r, i) => r.els[i], ref.local);
    const handle = js.asElement();
    if (!handle) return { ref, handle: null };
    const connected = await handle.evaluate((e) => e.isConnected);
    return { ref, handle: connected ? handle : null };
  } catch {
    return { ref, handle: null };
  }
}

/** A coordinate fallback is only safe while the page still shows what the snapshot showed. */
export function snapshotStillValid(env: ActEnv, ref: ElementRef): boolean {
  return !!env.refs && env.tab.page.url() === env.refs.url && ref.element.inViewport;
}

/**
 * Run an action, wait for the page to settle and tell the model what changed: a navigation, a new tab,
 * dialogs or downloads, or that nothing seemed to happen.
 */
export async function perform(env: ActEnv, fn: () => Promise<Outcome>, opts: PerformOptions = {}): Promise<ActionResult> {
  const { session, tab } = env;
  const page = tab.page;
  const urlBefore = page.url();
  const navBefore = tab.activity.navSeq;
  const mark = env.notices.size;
  const sigBefore = opts.detectNoChange ? await evaluateIn(page.mainFrame(), pageSignature, null).catch(() => '') : '';
  let outcome: Outcome;
  try {
    outcome = await fn();
  } catch (err) {
    outcome = { ok: false, message: `The action failed: ${shortError(err)}. Look at the page again and try another way.` };
  }
  const settled = await settle(page, tab.activity, navBefore, opts.quietMs);
  await session.idle();
  if (session.active && session.active !== tab) await settle(session.active.page, session.active.activity, -1, opts.quietMs);
  await tab.verified;
  await session.active?.verified;
  const extra = env.notices.since(mark);
  const tail = extra.length ? ` ${extra.join(' ')}` : '';
  if (!outcome.ok) return { ok: false, message: outcome.message + tail, ...(outcome.point ? { point: outcome.point } : {}) };
  const active = session.active;
  let summary: string;
  if (active && active !== tab) {
    summary = `${outcome.did}. The active tab is now ${active.id} (${truncate(active.page.url(), 150)}).`;
  } else if (page.isClosed()) {
    summary = `${outcome.did}. The tab closed itself.`;
  } else if (page.url() !== urlBefore) {
    const title = await page.title().catch(() => '');
    const status = tab.activity.mainStatus;
    const titled = title ? ` ("${truncate(title, 80)}")` : '';
    summary =
      outcome.target && page.url() === outcome.target
        ? `${outcome.did}${titled}.`
        : `${outcome.did}. The page ${outcome.target ? 'ended up at' : 'navigated to'} ${truncate(page.url(), 200)}${titled}.`;
    if (status !== null && status >= 400) summary += ` The server answered HTTP ${status}.`;
    if (settled.timedOut) summary += ' It is still loading.';
  } else if (opts.detectNoChange) {
    const sigAfter = await evaluateIn(page.mainFrame(), pageSignature, null).catch(() => '');
    summary =
      sigBefore && sigAfter === sigBefore && !extra.length
        ? `${outcome.did}, but nothing seemed to change. Check the next snapshot; the page may need another element, a scroll or a short wait.`
        : `${outcome.did}.`;
  } else {
    summary = `${outcome.did}.`;
  }
  return { ok: true, message: summary + tail, ...(outcome.point ? { point: outcome.point } : {}) };
}
