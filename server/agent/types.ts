import type {
  AgentStatus,
  Campaign,
  ChatMessage,
  EventLevel,
  HelpRequest,
  ModelRole,
  Run,
  RunKind,
  Task,
} from '../../shared/types';
import type { PageSnapshot } from '../browser/types';
import type { Deps } from '../deps';
import type { JsonSchema } from '../llm/types';

/**
 * AGENT DESIGN
 *
 * The agent works in RUNS. A run pursues one objective (usually one task) through a step loop:
 *
 *   each step:  build prompt  →  one model call  →  execute the tool calls it returned  →  append to the step log
 *
 * The prompt is rebuilt from our own state every step (stateless model calls):
 *   system  = identity + rules + tool guide + product brief + strategy + playbook digest      (stable → cached)
 *   stable  = [objective/task brief, step 1 record, step 2 record, ...]                        (append-only → cached prefix)
 *   parts   = current page snapshot (elements, text excerpt) + screenshot + owner messages + plan + reminders
 *
 * Because the step log lives in the database, a run survives restarts and human take-overs, context never
 * grows beyond a few thousand tokens per step, and no provider-specific conversation state is ever replayed.
 */

export type ToolGroup =
  | 'browser' // drive the cloud browser
  | 'research' // web search, read URLs, YouTube, deep research
  | 'memory' // playbook / lessons / skills / facts
  | 'tasks' // backlog management
  | 'selling' // landing pages, tracked links, leads, metrics, images
  | 'files' // uploaded documents and generated assets
  | 'accounts' // credentials vault
  | 'human' // ask the owner, notify
  | 'control'; // update_plan, finish

export interface ToolOutcome {
  ok: boolean;
  /** What the model sees as the result on its next step. Keep it compact; the loop truncates very long text. */
  text: string;
  /** One line for the step log and activity feed. Defaults to the first line of `text`. */
  brief?: string;
  /** Ends the run with this result. */
  finish?: { status: 'done' | 'failed' | 'blocked'; summary: string; helpRequestId?: string };
  /** Logged instead of the raw arguments (use it to keep secrets and huge payloads out of the log). */
  redactedArgs?: Record<string, unknown>;
  /** The tool observed the page again, so the element numbers of this step's snapshot no longer apply. */
  renumbered?: boolean;
}

/** Per-run scratch state, persisted with the run after every step so a run can resume after a restart. */
export interface RunState {
  /** The agent's own working plan / todo list for this run (markdown), recited to it every step. */
  plan: string;
  /** Result texts of the previous step's actions, shown once on the next step. */
  pendingResults: { tool: string; ok: boolean; text: string }[];
  /** Free-form flags tools may set (e.g. paymentApproved). */
  flags: Record<string, unknown>;
}

export interface ToolContext {
  deps: Deps;
  campaign: Campaign;
  task: Task | null;
  run: Run;
  signal: AbortSignal;
  state: RunState;
  /** The page snapshot of this step (its element numbers are the browser's current ones), when there is one. */
  snapshot?: PageSnapshot | null;
  /** Add an entry to the activity feed. */
  log(title: string, level?: EventLevel, data?: Record<string, unknown>): Promise<void>;
}

export interface AgentTool<A = any> {
  name: string;
  group: ToolGroup;
  description: string;
  /** See JsonSchema in server/llm/types.ts for the portable subset. */
  parameters: JsonSchema;
  /**
   * true for tools that act on the page. Before running them the loop waits for the agent's turn
   * (the human may hold the browser) and after them it takes a fresh snapshot.
   */
  usesBrowser?: boolean;
  run(args: A, ctx: ToolContext): Promise<ToolOutcome>;
}

export interface LoopOptions {
  campaign: Campaign;
  task: Task | null;
  kind: RunKind;
  title: string;
  /** What this run must achieve, markdown. */
  objective: string;
  toolGroups: ToolGroup[];
  maxSteps: number;
  /** Model role to think with (default 'agent'). */
  role?: ModelRole;
  signal: AbortSignal;
}

export type LoopOutcome =
  | 'done'
  | 'failed'
  | 'blocked' // waiting for the owner (see helpRequestId)
  | 'stopped' // aborted by the owner / shutdown
  | 'out_of_steps'
  | 'budget' // daily model budget reached
  | 'error'; // provider or infrastructure failure

export interface LoopResult {
  run: Run;
  outcome: LoopOutcome;
  summary: string;
  helpRequestId?: string;
}

/**
 * The 24/7 scheduler. One instance per process; it runs at most one run at a time:
 *   onboarding (build the product brief + first strategy)  →  loop { owner chat → due review → due learning → next task → plan more }
 */
export interface Supervisor {
  /** Begin the background loop (no-op when already started). Honors the persisted enabled flag. */
  start(): void;
  /** Stop the loop and abort the current run; resolves when it has wound down. */
  shutdown(): Promise<void>;
  /** Owner switch. */
  enable(): Promise<AgentStatus>;
  disable(): Promise<AgentStatus>;
  /** Abort only the current run; the loop continues with the next one. */
  stopRun(): Promise<AgentStatus>;
  /** Skip the current idle sleep. */
  wake(): void;
  /** The owner's "start the next task now": clears retry delays and pacing waits, then wakes the loop. */
  runNow?(): Promise<AgentStatus>;
  status(): Promise<AgentStatus>;
  /** The owner sent a chat message: answer it soon and let it steer the current/next run. */
  onOwnerMessage(message: ChatMessage): void;
  /** The owner answered/dismissed a help request: unblock the task that was waiting for it. */
  onHelpClosed(help: HelpRequest): Promise<void>;
}
