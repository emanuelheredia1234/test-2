import type { Run, RunKind, Task } from '../../../shared/types';
import type { Deps } from '../../deps';
import { createLogger } from '../../util/log';
import type { runLoop } from '../loop';
import type { ToolGroup } from '../types';
import type { AbortReason, AgentRunReport, AgentRunRequest } from './env';

const log = createLogger('supervisor');

export interface ActiveRun {
  controller: AbortController;
  reason: AbortReason | null;
  kind: RunKind;
  title: string;
  groups: ToolGroup[];
  campaignId: string;
  task: Task | null;
  /** Filled from the loop's run.started event (the loop creates the run itself). */
  run: Run | null;
}

/**
 * The one agent run that may be in progress: abortable by the owner, the off switch and shutdown,
 * and capped in wall-clock time. `onChange` fires whenever the current run or its step count changes.
 */
export class RunSlot {
  private active: ActiveRun | null = null;

  constructor(
    private readonly deps: Deps,
    private readonly loop: typeof runLoop,
    private readonly capMs: number,
    private readonly onChange: () => void,
  ) {}

  get current(): ActiveRun | null {
    return this.active;
  }

  async run(req: AgentRunRequest): Promise<AgentRunReport> {
    const active: ActiveRun = {
      controller: new AbortController(),
      reason: null,
      kind: req.kind,
      title: req.title,
      groups: req.toolGroups,
      campaignId: req.campaign.id,
      task: req.task,
      run: null,
    };
    this.active = active;
    const timer = setTimeout(() => this.abort('timeout'), this.capMs);
    this.onChange();
    try {
      const result = await this.loop(this.deps, { ...req, signal: active.controller.signal });
      return { result, aborted: active.reason };
    } finally {
      clearTimeout(timer);
      this.active = null;
      this.onChange();
    }
  }

  abort(reason: AbortReason): void {
    const a = this.active;
    if (!a || a.controller.signal.aborted) return;
    a.reason = reason;
    const why: Record<AbortReason, string> = {
      owner: 'the owner stopped the run',
      disabled: 'the owner switched the agent off',
      shutdown: 'the server is shutting down',
      timeout: `the run reached its ${Math.round(this.capMs / 60_000)}-minute time limit`,
    };
    log.info(`aborting run "${a.title}": ${why[reason]}`);
    a.controller.abort(why[reason]);
  }

  /** Keep the current run in step with the loop's `run.started` and `step` events. */
  track(type: string, runId: string | null, data: Record<string, unknown>): void {
    const a = this.active;
    if (!a) return;
    if (type === 'run.started' && !a.run) {
      const run = data.run as Run | undefined;
      if (!run || run.campaignId !== a.campaignId || run.kind !== a.kind || (run.taskId ?? null) !== (a.task?.id ?? null)) return;
      a.run = run;
      this.onChange();
    } else if (type === 'step' && a.run && runId === a.run.id && typeof data.index === 'number') {
      a.run = { ...a.run, steps: data.index };
      this.onChange();
      // The loop saved the run's totals (cost, tokens, provider, model) before this event: carry them too, or the
      // dashboard shows "$0.00 · 0 tokens" for a running run.
      const id = a.run.id;
      void this.deps.repos.runs
        .get(id)
        .then((fresh) => {
          if (!fresh || this.active !== a || a.run?.id !== id) return;
          a.run = { ...fresh, steps: Math.max(fresh.steps, a.run.steps) };
          this.onChange();
        })
        .catch(() => undefined);
    }
  }
}
