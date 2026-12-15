import type { ChatMessage, EventLevel, Memory, ProviderId, Run, RunStatus, StepAction } from '../../shared/types';
import type { Deps } from '../deps';
import type { PageSnapshot } from '../browser/types';
import type { LlmResponse, Part, ToolSpec } from '../llm/types';
import { LlmError } from '../llm/types';
import { BudgetExceededError, NoProviderError } from '../util/errors';
import { createLogger } from '../util/log';
import { errorMessage, isAbortError, sleep, truncate } from '../util/misc';
import { actionLine, actionSignature, deriveNote, objectiveBlock, oneLine, stableBlocks, stepRecord, volatileText } from './context';
import { APPROVAL_WINDOW_STEPS } from './guard';
import { buildSystemPrompt } from './prompts';
import { executeCalls, MAX_CALLS_PER_STEP, type StepExecution } from './tools/execute';
import { isApproval } from './tools/human';
import { carriedSpendUsd } from './tools/spend';
import { getTools } from './tools/index';
import type { AgentTool, LoopOptions, LoopOutcome, LoopResult, RunState, ToolContext, ToolGroup } from './types';

const log = createLogger('agent');

const RUN_STATUS: Record<LoopOutcome, RunStatus> = {
  done: 'completed',
  failed: 'failed',
  blocked: 'blocked',
  stopped: 'stopped',
  out_of_steps: 'failed',
  budget: 'stopped',
  error: 'failed',
};
const FINISH_LEVEL: Record<LoopOutcome, EventLevel> = {
  done: 'success',
  failed: 'error',
  blocked: 'warn',
  stopped: 'warn',
  out_of_steps: 'warn',
  budget: 'warn',
  error: 'error',
};

const MAX_INFRA_FAILURES = 3;
const STUCK_WARN = 3;
const STUCK_FAIL = 6;
/** Repeats are counted over this many recent steps. */
const STUCK_WINDOW = 12;
const PLAYBOOK_DIGEST_SIZE = 12;
/** Digest slots kept for the campaign's own lessons and skills, so the seeded global playbook cannot crowd them out. */
const PLAYBOOK_OWN_SLOTS = 6;
/** Candidates read for the digest (campaign + global, by importance then recency). */
const PLAYBOOK_POOL = 60;
const MAX_OUTPUT_TOKENS = 16_000;

const REFUSAL_HINT =
  "Your previous reply was stopped by the model provider's safety system, so nothing happened. If the objective asks for something you should not do, finish with status failed and explain why; otherwise continue with a clearly legitimate approach.";
const NO_TOOL_HINT = 'Your previous reply contained no tool call, so nothing happened. You act only through tools: call the next tool now, or finish if the work is complete.';
const CUT_OFF_HINT = 'Your previous reply hit the output limit before any tool call. Think less per step, act in smaller steps and call a tool now.';

interface Ending {
  outcome: LoopOutcome;
  summary: string;
  error?: string | null;
  helpRequestId?: string;
}

/**
 * The playbook digest: the most important memories (pool order: importance, then recency), with up to
 * PLAYBOOK_OWN_SLOTS of them reserved for the campaign's own ones, in pool order.
 */
export function playbookDigest(pool: Memory[]): Memory[] {
  const own = new Set(pool.filter((m) => m.campaignId !== null).slice(0, PLAYBOOK_OWN_SLOTS));
  const others = pool.filter((m) => !own.has(m)).slice(0, PLAYBOOK_DIGEST_SIZE - own.size);
  const chosen = new Set([...own, ...others]);
  return pool.filter((m) => chosen.has(m));
}

/**
 * Run one objective to completion through single-turn model calls. Never throws: every failure becomes a LoopResult.
 */
export async function runLoop(deps: Deps, opts: LoopOptions): Promise<LoopResult> {
  let run: Run;
  try {
    run = await deps.repos.runs.create({ campaignId: opts.campaign.id, taskId: opts.task?.id ?? null, kind: opts.kind, title: opts.title });
  } catch (err) {
    log.error('could not create the run', err);
    const now = new Date().toISOString();
    const summary = `Could not start the run: ${errorMessage(err)}`;
    const detached: Run = {
      id: '',
      campaignId: opts.campaign.id,
      taskId: opts.task?.id ?? null,
      kind: opts.kind,
      status: 'failed',
      title: opts.title,
      provider: null,
      model: null,
      steps: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      summary,
      error: summary,
      startedAt: now,
      endedAt: now,
    };
    return { run: detached, outcome: 'error', summary };
  }
  return new AgentRun(deps, opts, run).execute();
}

class AgentRun {
  private readonly state: RunState = { plan: '', pendingResults: [], flags: {} };
  private readonly records: string[] = [];
  private readonly tools: AgentTool[];
  private readonly specs: ToolSpec[];
  private readonly browserTools: Set<string>;
  private readonly groups: ToolGroup[];
  private readonly hasBrowser: boolean;
  private readonly objective: string;
  private system = '';
  private browserUsed = false;
  private totals = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  private provider: ProviderId | null = null;
  private model: string | null = null;
  private infraFailures = 0;
  /** Consecutive steps that could not be saved to the database. */
  private storeFailures = 0;
  private refusals = 0;
  private toolless = 0;
  private signatures: { step: number; sig: string }[] = [];
  private attention: string[] = [];
  private lastNote = '';
  private done = 0;

  constructor(
    private readonly deps: Deps,
    private readonly opts: LoopOptions,
    private run: Run,
  ) {
    this.groups = [...new Set<ToolGroup>([...opts.toolGroups, 'control'])];
    this.tools = getTools(this.groups);
    this.specs = this.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
    this.browserTools = new Set(this.tools.filter((t) => t.usesBrowser).map((t) => t.name));
    this.hasBrowser = this.groups.includes('browser');
    this.objective = objectiveBlock(opts, run);
  }

  private get signal(): AbortSignal {
    return this.opts.signal;
  }

  async execute(): Promise<LoopResult> {
    let ending: Ending;
    try {
      await this.deps.bus.emit({ type: 'run.started', campaignId: this.opts.campaign.id, runId: this.run.id, title: `Started: ${this.opts.title}`, data: { run: this.run } });
      await this.prepare();
      ending = await this.loop();
    } catch (err) {
      ending = this.classify(err);
    }
    return this.end(ending);
  }

  /** System prompt (once per run, reused verbatim every step) and approvals carried over from earlier attempts. */
  private async prepare(): Promise<void> {
    const { repos, settings, config } = this.deps;
    const [current, pool] = await Promise.all([
      settings.get(),
      repos.memories.list({ campaignId: this.opts.campaign.id, kinds: ['playbook', 'lesson', 'skill'], status: 'active', limit: PLAYBOOK_POOL }),
    ]);
    const playbook = playbookDigest(pool);
    this.system = buildSystemPrompt({ appName: config.appName, campaign: this.opts.campaign, settings: current, kind: this.opts.kind, toolGroups: this.groups, playbook });

    const task = this.opts.task;
    if (!task) return;
    const weekAgo = Date.now() - 7 * 86_400_000;
    const answered = (await repos.help.list({ status: 'resolved', campaignId: this.opts.campaign.id, limit: 200 })).filter(
      (h) => h.taskId === task.id && Date.parse(h.resolvedAt ?? h.createdAt) >= weekAgo && isApproval(h.response),
    );
    // Purchase buttons unlock again only for a spend approved for this task (request_spend), up to its amount; an
    // answered ask_owner kind "payment" (the owner entering a card) approves no spending by itself.
    const carried = await carriedSpendUsd(this.deps, task.id, answered, weekAgo);
    if (carried !== null) {
      this.state.flags.spendApproved = true;
      this.state.flags.spendApprovedUsd = carried;
    }
    const approvals = answered.filter((h) => h.kind === 'approval' || h.kind === 'payment');
    if (approvals.length === 0) return;
    this.state.flags.approvedAtStep = 0;
    this.attention.push(
      `The owner already approved for this task (valid for the first ${APPROVAL_WINDOW_STEPS} steps): ${approvals
        .slice(0, 3)
        .map((h) => `"${truncate(h.title, 120)}" → "${truncate(h.response ?? '', 120)}"`)
        .join('; ')}.`,
    );
  }

  private async loop(): Promise<Ending> {
    const { deps, opts } = this;
    while (this.done < opts.maxSteps) {
      if (this.signal.aborted) return this.stopped();
      const n = this.done + 1;

      let snapshot: PageSnapshot | null = null;
      let browserError: string | null = null;
      if (this.hasBrowser) {
        await deps.browser.waitForAgentTurn(this.signal);
        try {
          snapshot = await deps.browser.observe({ screenshot: true });
          this.browserUsed = true;
        } catch (err) {
          if (this.signal.aborted) throw err;
          browserError = errorMessage(err);
          if (++this.infraFailures >= MAX_INFRA_FAILURES) return { outcome: 'error', summary: `The browser is not working: ${browserError}`, error: browserError };
        }
      }

      const settings = await deps.settings.get();
      const ownerMessages = (await deps.repos.messages.unseenByAgent()).filter((m) => m.campaignId === null || m.campaignId === opts.campaign.id);
      const spent = await deps.brain.spentToday().catch(() => null);
      const attention = [...this.attention, ...this.deadlineWarning(n)];
      const text = volatileText({
        now: new Date(),
        step: n,
        maxSteps: opts.maxSteps,
        budget: spent === null ? null : { spentUsd: spent, dailyUsd: settings.dailyBudgetUsd },
        plan: this.state.plan,
        pending: this.state.pendingResults,
        attention,
        ownerMessages,
        browser: this.hasBrowser ? { snapshot, error: browserError } : null,
      });
      const parts: Part[] = [{ type: 'text', text }];
      if (snapshot?.screenshot) parts.push({ type: 'image', mime: snapshot.screenshot.mime, data: snapshot.screenshot.data });

      let res: LlmResponse & { provider: ProviderId };
      try {
        res = await deps.brain.call(
          { role: opts.role ?? 'agent', campaignId: opts.campaign.id, runId: this.run.id },
          {
            system: this.system,
            stable: stableBlocks(this.objective, this.records),
            parts,
            tools: this.specs,
            requireTool: true,
            effort: settings.effort,
            cacheKey: this.run.id,
            maxOutputTokens: MAX_OUTPUT_TOKENS,
            signal: this.signal,
          },
        );
      } catch (err) {
        if (this.isFatal(err)) throw err;
        log.warn(`model call failed (run ${this.run.id}, attempt ${this.infraFailures + 1})`, errorMessage(err));
        if (++this.infraFailures >= MAX_INFRA_FAILURES) return { outcome: 'error', summary: `The model could not be reached: ${errorMessage(err)}`, error: errorMessage(err) };
        await sleep(Math.min(2000 * 2 ** (this.infraFailures - 1), 15_000), this.signal);
        continue;
      }
      if (!browserError) this.infraFailures = 0;
      this.attention = [];
      this.totals.inputTokens += res.usage.inputTokens;
      this.totals.outputTokens += res.usage.outputTokens;
      this.totals.costUsd += res.usage.costUsd;
      this.provider = res.provider;
      this.model = res.model;

      const ending = res.stop === 'refusal' || res.stop === 'blocked'
        ? await this.onRefusal(n, res, ownerMessages)
        : res.toolCalls.length === 0
          ? await this.onToolless(n, res, ownerMessages)
          : await this.onToolCalls(n, res, snapshot, ownerMessages);
      if (ending) return ending;
      if (this.storeFailures >= MAX_INFRA_FAILURES) {
        return { outcome: 'error', summary: 'The last steps could not be saved to the database, so the run was ended.', error: 'database unavailable' };
      }
    }
    const plan = this.state.plan.trim();
    return {
      outcome: 'out_of_steps',
      summary: truncate(`Used all ${opts.maxSteps} steps without finishing.${this.lastNote ? ` Last step: ${this.lastNote}` : ''}${plan ? `\n\nPlan at the end:\n${plan}` : ''}`, 4000),
      error: `Ran out of steps (${opts.maxSteps})`,
    };
  }

  private deadlineWarning(n: number): string[] {
    const left = this.opts.maxSteps - n;
    if (left === 0) return ['This is your LAST step. Call finish now with an honest summary (you may save a memory in the same reply first).'];
    if (left === 1) return ['Only 2 steps left including this one. Wrap up: save what you learned, update the plan with next actions, and finish in the next step at the latest.'];
    return [];
  }

  private async onRefusal(n: number, res: LlmResponse, owner: ChatMessage[]): Promise<Ending | null> {
    this.refusals++;
    this.toolless = 0;
    const note = res.text.trim() ? truncate(oneLine(res.text), 300) : '(the reply was stopped by the safety system)';
    await this.storeStep(n, note, ['- (no action: reply stopped by the safety system)'], [], res, owner, [{ tool: 'system', ok: false, text: REFUSAL_HINT }]);
    if (this.refusals >= 2) return { outcome: 'failed', summary: 'The model declined to continue twice in a row, so the run was ended.', error: 'refused' };
    return null;
  }

  private async onToolless(n: number, res: LlmResponse, owner: ChatMessage[]): Promise<Ending | null> {
    this.refusals = 0;
    const reply = res.text.trim();
    if (this.opts.kind === 'chat' && reply) {
      await this.storeStep(n, truncate(oneLine(reply), 300), ['- (replied to the owner)'], [], res, owner, []);
      await this.sendChatReply(reply);
      return { outcome: 'done', summary: truncate(reply, 4000) };
    }
    this.toolless++;
    await this.storeStep(n, reply ? truncate(oneLine(reply), 300) : '(empty reply)', ['- (no tool call)'], [], res, owner, [
      { tool: 'system', ok: false, text: res.stop === 'max_tokens' ? CUT_OFF_HINT : NO_TOOL_HINT },
    ]);
    if (this.toolless >= 3) return { outcome: 'failed', summary: 'The model answered three times in a row without using a tool, so the run was ended.', error: 'no tool calls' };
    return null;
  }

  private async onToolCalls(n: number, res: LlmResponse, snapshot: PageSnapshot | null, owner: ChatMessage[]): Promise<Ending | null> {
    this.refusals = 0;
    this.toolless = 0;
    const exec = await executeCalls({ calls: res.toolCalls, tools: this.tools, ctx: this.context(n), snapshot, settings: await this.deps.settings.get(), step: n });
    if (exec.usedBrowser) this.browserUsed = true;

    const note = deriveNote(res.text, res.toolCalls.map((c) => ({ name: c.name, args: c.args ?? {} })), this.browserTools);
    const lines = exec.actions.map((a) => actionLine(a.tool, a.loggedArgs, a.ok, a.brief));
    const pending = exec.actions.map((a) => ({ tool: a.tool, ok: a.ok, text: a.text }));
    if (exec.dropped.length > 0) {
      const msg = `Only the first ${MAX_CALLS_PER_STEP} tool calls of a reply run; these were dropped: ${exec.dropped.join(', ')}. Repeat them if still needed.`;
      lines.push(`- (dropped: ${exec.dropped.join(', ')})`);
      pending.push({ tool: 'system', ok: false, text: msg });
    }
    const actions: StepAction[] = exec.actions.map((a) => ({ tool: a.tool, args: a.loggedArgs, ok: a.ok, result: a.brief }));
    await this.storeStep(n, note, lines, actions, res, owner, pending);

    if (exec.fatal) return this.classify(exec.fatal);
    if (exec.finish) {
      // In chat the owner waits for an answer: a finish summary stands in for the reply unless one was sent.
      if (this.opts.kind === 'chat' && exec.finish.status !== 'blocked' && this.state.flags.messagedOwner !== true) await this.sendChatReply(exec.finish.summary);
      return { outcome: exec.finish.status, summary: exec.finish.summary, helpRequestId: exec.finish.helpRequestId, error: exec.finish.status === 'failed' ? truncate(exec.finish.summary, 500) : null };
    }
    return this.detectStuck(n, exec, snapshot);
  }

  /** Same tool + arguments on the same page: warn at 3 repeats, end the run at 6 (within the recent window). */
  private detectStuck(n: number, exec: StepExecution, snapshot: PageSnapshot | null): Ending | null {
    const url = this.hasBrowser ? (snapshot?.url ?? this.deps.browser.status().url) : null;
    const current = exec.actions.map((a) => ({
      tool: a.tool,
      sig: actionSignature(a.tool, a.args, url, this.browserTools.has(a.tool) ? (snapshot?.scroll.y ?? null) : null),
    }));
    this.signatures = [...this.signatures, ...current.map(({ sig }) => ({ step: n, sig }))].filter((s) => s.step > n - STUCK_WINDOW);
    const warned = new Set<string>();
    for (const { tool, sig } of current) {
      const count = this.signatures.filter((s) => s.sig === sig).length;
      if (count >= STUCK_FAIL) {
        return { outcome: 'failed', summary: `Stuck: repeated ${tool} with the same arguments ${count} times on the same page without progress.`, error: 'stuck' };
      }
      if (count >= STUCK_WARN && !warned.has(sig)) {
        warned.add(sig);
        this.attention.push(
          `You have now called ${tool} with the same arguments ${count} times on this page. It is not working: stop repeating it, look at the page and results again and try a different approach (or ask the owner, or finish).`,
        );
      }
    }
    return null;
  }

  private context(n: number): ToolContext {
    const { deps, opts } = this;
    return {
      deps,
      campaign: opts.campaign,
      task: opts.task,
      run: { ...this.run, steps: n - 1 },
      signal: this.signal,
      state: this.state,
      log: async (title, level = 'info', data = {}) => {
        await deps.bus.emit({ type: 'log', level, campaignId: opts.campaign.id, runId: this.run.id, title, data });
      },
    };
  }

  private async storeStep(
    n: number,
    note: string,
    lines: string[],
    actions: StepAction[],
    res: LlmResponse,
    owner: ChatMessage[],
    pending: RunState['pendingResults'],
  ): Promise<void> {
    const { repos, bus, browser } = this.deps;
    this.done = n;
    this.lastNote = note;
    this.records.push(stepRecord(n, note, lines));
    this.state.pendingResults = pending;
    const url = this.hasBrowser ? browser.status().url : null;
    try {
      await repos.runs.addStep({ runId: this.run.id, index: n, note, actions, url, costUsd: res.usage.costUsd });
      this.run =
        (await repos.runs.update(this.run.id, {
          steps: n,
          inputTokens: this.totals.inputTokens,
          outputTokens: this.totals.outputTokens,
          costUsd: this.totals.costUsd,
          provider: this.provider,
          model: this.model,
        })) ?? this.run;
      await repos.runs.setState(this.run.id, this.state);
      await repos.messages.markSeen(owner.map((m) => m.id));
      await bus.emit({ type: 'step', campaignId: this.opts.campaign.id, runId: this.run.id, title: note, data: { runId: this.run.id, index: n, note, actions, url } });
      this.storeFailures = 0;
    } catch (err) {
      log.error(`could not store step ${n} of run ${this.run.id}`, err);
      this.storeFailures++;
    }
  }

  private async sendChatReply(content: string): Promise<void> {
    const message = await this.deps.repos.messages.add({ campaignId: this.opts.campaign.id, role: 'agent', content: content.slice(0, 8000) });
    this.state.flags.messagedOwner = true;
    await this.deps.bus.emit({
      type: 'message',
      campaignId: this.opts.campaign.id,
      runId: this.run.id,
      title: `Reply: ${truncate(oneLine(content), 120)}`,
      data: { message },
    });
  }

  private isFatal(err: unknown): boolean {
    if (this.signal.aborted || isAbortError(err)) return true;
    if (err instanceof BudgetExceededError || err instanceof NoProviderError) return true;
    return err instanceof LlmError && (err.kind === 'aborted' || !err.retryable);
  }

  private stopped(): Ending {
    const reason = this.signal.reason;
    const why = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
    return { outcome: 'stopped', summary: `Stopped before finishing${why && why !== 'aborted' ? `: ${why}` : ''}.`, error: 'stopped' };
  }

  private classify(err: unknown): Ending {
    if (this.signal.aborted || isAbortError(err) || (err instanceof LlmError && err.kind === 'aborted')) return this.stopped();
    if (err instanceof BudgetExceededError) return { outcome: 'budget', summary: `Paused: ${err.message}. The work continues when the budget resets.`, error: err.message };
    log.error(`run ${this.run.id} ended with an error`, err);
    const message = err instanceof NoProviderError ? err.message : err instanceof LlmError ? `${err.provider}: ${err.message}` : errorMessage(err);
    return { outcome: 'error', summary: `Ended by an error: ${message}`, error: truncate(message, 1000) };
  }

  private async end(ending: Ending): Promise<LoopResult> {
    const { repos, bus, browser } = this.deps;
    let run = this.run;
    try {
      run =
        (await repos.runs.update(this.run.id, {
          status: RUN_STATUS[ending.outcome],
          summary: ending.summary,
          error: ending.error ?? null,
          endedAt: new Date(),
          steps: this.done,
          inputTokens: this.totals.inputTokens,
          outputTokens: this.totals.outputTokens,
          costUsd: this.totals.costUsd,
          provider: this.provider ?? undefined,
          model: this.model ?? undefined,
        })) ?? run;
      await repos.runs.setState(this.run.id, this.state);
    } catch (err) {
      log.error(`could not store the end of run ${this.run.id}`, err);
    }
    try {
      await bus.emit({
        type: 'run.finished',
        level: FINISH_LEVEL[ending.outcome],
        campaignId: this.opts.campaign.id,
        runId: this.run.id,
        title: `${ending.outcome === 'done' ? 'Finished' : `Ended (${ending.outcome.replace(/_/g, ' ')})`}: ${this.opts.title}`,
        data: { run },
      });
    } catch (err) {
      log.warn('could not emit run.finished', err);
    }
    if (this.browserUsed) {
      try {
        await browser.saveState();
      } catch (err) {
        log.warn('could not save the browser state after the run', errorMessage(err));
      }
    }
    return { run, outcome: ending.outcome, summary: ending.summary, ...(ending.helpRequestId ? { helpRequestId: ending.helpRequestId } : {}) };
  }
}
