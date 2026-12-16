import type { AppSettings, BrowserStatus } from '../../../shared/types';
import type { PageElement, PageSnapshot } from '../../browser/types';
import type { ToolCall } from '../../llm/types';
import { BudgetExceededError } from '../../util/errors';
import { errorMessage, truncate } from '../../util/misc';
import { redactArgs } from '../context';
import { type OutboundView, consumeGrant, loadOutbound, recordOutbound } from '../grants';
import { clickTarget, guardAction } from '../guard';
import type { AgentTool, ToolContext, ToolOutcome } from '../types';
import { validateArgs } from '../validate';
import { SNAPSHOT_BOUND_TOOLS } from './browser';
import { helpWait } from './human';
import { ALL_TOOLS } from './index';
import { MAX_RESULT_CHARS } from './shared';

/** Tool calls beyond this many in one reply are dropped (the model is told). */
export const MAX_CALLS_PER_STEP = 6;
const DEFAULT_TIMEOUT_MS = 120_000;

function toolTimeoutMs(name: string): number {
  if (name === 'deep_research') return 30 * 60_000;
  // Video understanding of a long video routinely takes longer than the default.
  if (name === 'watch_youtube') return 5 * 60_000;
  if (name === 'ask_owner' || name === 'request_spend') return helpWait.timeoutMs + 60_000;
  return DEFAULT_TIMEOUT_MS;
}

export interface ExecutedAction {
  tool: string;
  /** Validated arguments, used for stuck detection only (never logged). */
  args: Record<string, unknown>;
  /** Redacted, shortened arguments for the step log, events and later prompts. */
  loggedArgs: Record<string, unknown>;
  ok: boolean;
  /** Full result text for the next step (≤ 6,000 chars). */
  text: string;
  /** One line for the step log. */
  brief: string;
  /** false when the tool did not run (unknown, invalid, skipped, refused by the guard). */
  executed: boolean;
}

export interface StepExecution {
  actions: ExecutedAction[];
  /** Names of calls beyond MAX_CALLS_PER_STEP. */
  dropped: string[];
  finish: ToolOutcome['finish'] | null;
  usedBrowser: boolean;
  /** An error that ends the run: the run was aborted or the budget is used up. */
  fatal: unknown;
}

export interface ExecuteOptions {
  calls: ToolCall[];
  tools: AgentTool[];
  ctx: ToolContext;
  snapshot: PageSnapshot | null;
  settings: AppSettings;
  /** 1-based number of the current step. */
  step: number;
}

class ToolTimeoutError extends Error {
  constructor(tool: string, ms: number) {
    super(`${tool} timed out after ${Math.round(ms / 1000)}s`);
    this.name = 'ToolTimeoutError';
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const firstLine = (text: string) => truncate(text.split('\n').find((l) => l.trim()) ?? '', 300);
const pageKey = (s: BrowserStatus) => `${s.url ?? ''}|${s.tabs.find((t) => t.active)?.id ?? ''}`;

/** "navigate(url: string, note?: string)" — shown when arguments are invalid. */
function signature(tool: AgentTool): string {
  const required = new Set(tool.parameters.required ?? []);
  const parts = Object.entries(tool.parameters.properties).map(([name, raw]) => {
    const p = raw as { type?: string; enum?: unknown[] };
    const type = p.enum ? p.enum.map((e) => JSON.stringify(e)).join('|') : (p.type ?? 'any');
    return `${name}${required.has(name) ? '' : '?'}: ${type}`;
  });
  return `${tool.name}(${parts.join(', ')})`;
}

function describeAction(tool: string, args: Record<string, unknown>, el: PageElement | null): string {
  const target = el ? `"${truncate(el.name || el.attrs.placeholder || el.tag, 40)}"` : typeof args.x === 'number' ? `(${args.x}, ${args.y})` : '';
  switch (tool) {
    case 'navigate':
      return `Open ${truncate(String(args.url ?? ''), 80)}`;
    case 'click':
      return `Click ${target}`.trim();
    case 'type':
      return `Type into ${target || 'the focused field'}`;
    case 'fill_credentials':
      return 'Sign in with a stored account';
    case 'go':
      return `Go ${String(args.action ?? '')}`;
    case 'press':
      return `Press ${String(args.keys ?? '')}`;
    default:
      return target ? `${tool} ${target}` : tool.replace(/_/g, ' ');
  }
}

async function runWithTimeout(tool: AgentTool, args: Record<string, unknown>, ctx: ToolContext, ms: number): Promise<ToolOutcome> {
  const ac = new AbortController();
  const relay = () => ac.abort(ctx.signal.reason);
  if (ctx.signal.aborted) relay();
  else ctx.signal.addEventListener('abort', relay, { once: true });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new ToolTimeoutError(tool.name, ms);
      ac.abort(err);
      reject(err);
    }, ms);
  });
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => reject(ac.signal.reason instanceof Error ? ac.signal.reason : Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (ac.signal.aborted) onAbort();
    else ac.signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([tool.run(args, { ...ctx, signal: ac.signal }), timeout, aborted]);
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener('abort', relay);
  }
}

/** Run one reply's tool calls in order: validate, guard, wait for the browser, execute with a timeout. Never throws. */
export async function executeCalls(o: ExecuteOptions): Promise<StepExecution> {
  const { ctx, snapshot } = o;
  const byName = new Map(o.tools.map((t) => [t.name, t]));
  const out: StepExecution = {
    actions: [],
    dropped: o.calls.slice(MAX_CALLS_PER_STEP).map((c) => c.name),
    finish: null,
    usedBrowser: false,
    fatal: null,
  };
  /** Why the step's snapshot no longer matches the page: snapshot-bound actions after it are skipped. */
  let pageChanged: string | null = null;
  /** A browser action already ran in this step (the view may have scrolled or shifted since the snapshot). */
  let actedOnPage = false;
  /** The field this step last typed into: what a following `press` acts on. */
  let focused: PageElement | null = null;
  let outbound: OutboundView | null = null;

  const record = (tool: string, args: Record<string, unknown>, outcome: ToolOutcome, executed: boolean, logged?: Record<string, unknown>) => {
    out.actions.push({
      tool,
      args,
      loggedArgs: outcome.redactedArgs ? redactArgs(outcome.redactedArgs) : (logged ?? redactArgs(args)),
      ok: outcome.ok,
      text: truncate(outcome.text, MAX_RESULT_CHARS),
      brief: truncate(outcome.brief ?? firstLine(outcome.text), 300),
      executed,
    });
  };
  const refuse = (tool: string, args: Record<string, unknown>, text: string) => record(tool, args, { ok: false, text }, false);

  for (const call of o.calls.slice(0, MAX_CALLS_PER_STEP)) {
    const raw = isRecord(call.args) ? call.args : {};
    // Switched off or stopped while the model was answering: nothing it decided may still happen.
    if (ctx.signal.aborted) {
      out.fatal ??= ctx.signal.reason ?? new Error('aborted');
      refuse(call.name, raw, 'skipped: the run was stopped before this action ran.');
      continue;
    }
    if (out.finish) {
      refuse(call.name, raw, 'skipped: the run already finished with an earlier call in this step.');
      continue;
    }
    const tool = byName.get(call.name);
    if (!tool) {
      const known = ALL_TOOLS.some((t) => t.name === call.name);
      refuse(
        call.name,
        raw,
        `${known ? `The tool "${call.name}" is not available in this run.` : `Unknown tool "${call.name}".`} Available tools: ${o.tools.map((t) => t.name).join(', ')}.`,
      );
      continue;
    }
    const valid = validateArgs(tool.parameters, raw);
    if (!valid.ok) {
      refuse(tool.name, raw, `Invalid arguments for ${tool.name}: ${valid.errors.join('; ')}. Expected ${signature(tool)}.`);
      continue;
    }
    const args = valid.value;
    if (tool.usesBrowser && pageChanged && SNAPSHOT_BOUND_TOOLS.has(tool.name)) {
      refuse(tool.name, args, `skipped: ${pageChanged} — look at the new snapshot.`);
      continue;
    }
    // Coordinates are read off this step's screenshot: after another action the view may have scrolled or shifted,
    // and the point could land on a different element than the one the guard checked.
    if (tool.name === 'click' && typeof args.index !== 'number' && actedOnPage) {
      refuse(tool.name, args, 'skipped: a click by coordinates must be the first page action of a step (the page may have moved since the screenshot) — repeat it in the next step.');
      continue;
    }
    const target = tool.name === 'click' || typeof args.index === 'number' ? clickTarget(snapshot, args) : null;
    // Text typed into a password field never reaches the log.
    const logged = tool.name === 'type' && target?.sensitive ? redactArgs({ ...args, text: '[redacted]' }) : undefined;
    if (tool.usesBrowser && !outbound) outbound = await loadOutbound(ctx.deps, ctx.campaign.id).catch(() => null);
    const verdict = guardAction({ tool: tool.name, args, snapshot, autonomy: o.settings.autonomy, state: ctx.state, step: o.step, outbound, focused });
    if (verdict.refusal) {
      record(tool.name, args, verdict.refusal, false, logged);
      continue;
    }
    // The approval it uses and the outbound count: applied once the action has run (also when it timed out or threw,
    // since it may still have happened), not when the tool reported that it did nothing.
    const settle = async (wentThrough: boolean) => {
      if (!wentThrough) return;
      if (verdict.useGrant) await consumeGrant(ctx.deps, ctx.task?.id ?? null, ctx.state, verdict.useGrant);
      if (verdict.publishOn) await recordOutbound(ctx.deps, ctx.campaign.id, verdict.publishOn, outbound ?? undefined);
    };

    try {
      let before = '';
      if (tool.usesBrowser) {
        const ownerHeld = ctx.deps.browser.control() === 'human';
        await ctx.deps.browser.waitForAgentTurn(ctx.signal);
        if (ownerHeld) {
          // The owner may have changed the page while this step waited: its snapshot (and element numbers) are stale.
          pageChanged = 'the owner used the browser while this step waited';
          if (SNAPSHOT_BOUND_TOOLS.has(tool.name)) {
            refuse(tool.name, args, 'skipped: the owner used the browser while this step waited — look at the new snapshot.');
            continue;
          }
        }
        out.usedBrowser = true;
        before = pageKey(ctx.deps.browser.status());
        const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim() : describeAction(tool.name, args, target);
        const x = target?.x ?? (typeof args.x === 'number' ? args.x : undefined);
        const y = target?.y ?? (typeof args.y === 'number' ? args.y : undefined);
        ctx.deps.bus.ephemeral('action', { tool: tool.name, label: truncate(note, 120), x, y }, { campaignId: ctx.campaign.id, runId: ctx.run.id });
      }
      // Tools see the step's snapshot only while it still describes the page exactly (no page action ran before them).
      const current = pageChanged || actedOnPage ? null : snapshot;
      if (tool.usesBrowser) actedOnPage = true;
      let outcome = await runWithTimeout(tool, args, { ...ctx, snapshot: current }, toolTimeoutMs(tool.name)).catch(async (err: unknown) => {
        await settle(true).catch(() => undefined);
        throw err;
      });
      // A failed write here must not turn an action that ran into a reported failure (the run state is updated first).
      await settle(outcome.ok).catch(() => undefined);
      if (tool.name === 'type') focused = target ?? (typeof args.index === 'number' ? null : focused);
      const failedBefore = out.actions.find((a) => a.executed && !a.ok);
      if (outcome.finish?.status === 'done' && failedBefore) {
        outcome = {
          ok: false,
          text: `Not finished: ${failedBefore.tool} failed earlier in this step ("${failedBefore.brief}"). Check the new state and call finish again once the work is really done.`,
        };
      }
      record(tool.name, args, outcome, true, logged);
      if (tool.usesBrowser && pageKey(ctx.deps.browser.status()) !== before) pageChanged = 'the page changed';
      else if (outcome.renumbered) pageChanged = `${tool.name} refreshed the element numbers`;
      if (outcome.finish) out.finish = outcome.finish;
    } catch (err) {
      if (ctx.signal.aborted || err instanceof BudgetExceededError) {
        out.fatal = ctx.signal.aborted ? (ctx.signal.reason ?? err) : err;
        record(tool.name, args, { ok: false, text: ctx.signal.aborted ? 'Interrupted: the run was stopped.' : errorMessage(err) }, true, logged);
        break;
      }
      const message = err instanceof ToolTimeoutError ? `${err.message}; it may still have had an effect — check before retrying.` : `Error: ${errorMessage(err)}`;
      record(tool.name, args, { ok: false, text: truncate(message, 600) }, true, logged);
    }
  }
  return out;
}
