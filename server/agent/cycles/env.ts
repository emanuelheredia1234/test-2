import type { Campaign, EventLevel, Task } from '../../../shared/types';
import type { Deps } from '../../deps';
import type { Mutex } from '../../util/misc';
import type { LoopOptions, LoopResult, ToolGroup } from '../types';

/** Why the supervisor aborted a run (null in a report = the run ended on its own). */
export type AbortReason = 'owner' | 'disabled' | 'shutdown' | 'timeout';

export type AgentRunRequest = Omit<LoopOptions, 'signal'>;

export interface AgentRunReport {
  result: LoopResult;
  aborted: AbortReason | null;
}

/** What a cycle may use. One env per cycle; `signal` aborts when the agent is switched off or the process stops. */
export interface CycleEnv {
  deps: Deps;
  now(): Date;
  signal: AbortSignal;
  memo: ScheduleMemo;
  /** Serialises task status changes between the loop and owner actions (help answers). */
  taskLock: Mutex;
  /** Run the agent loop as the supervisor's current run (abortable, wall-clock capped). */
  runAgent(req: AgentRunRequest): Promise<AgentRunReport>;
}

/** Thrown by runAgent when the cycle was interrupted (switched off / shutting down) before the run began. */
export class CycleInterrupted extends Error {
  constructor() {
    super('The cycle was interrupted');
    this.name = 'CycleInterrupted';
  }
}

/** The kinds of supervisor work that are retried on a cool-down after an infrastructure error. */
export type CooldownKey = 'chat' | `review:${string}` | `learn:${string}`;

export interface OnboardingState {
  failures: number;
  /** Epoch ms before which onboarding is not retried. */
  retryAt: number;
  /** The brief was built during this onboarding attempt series (retries reuse it). */
  briefReady: boolean;
}

/** In-memory scheduling state (retries, cool-downs, round-robin). Losing it on a restart is harmless. */
export class ScheduleMemo {
  readonly onboarding = new Map<string, OnboardingState>();
  readonly lastPlanAt = new Map<string, number>();
  /** Failed chat attempts, keyed by the id of the oldest unanswered message. */
  readonly chatFailures = new Map<string, number>();
  private readonly cooldowns = new Map<CooldownKey, number>();
  lastTaskCampaign: string | null = null;

  until(key: CooldownKey): number {
    return this.cooldowns.get(key) ?? 0;
  }
  setCooldown(key: CooldownKey, untilMs: number): void {
    this.cooldowns.set(key, untilMs);
  }
  clearCooldown(key: CooldownKey): void {
    this.cooldowns.delete(key);
  }
  /** The owner asked for work now: forget the pacing waits (planning, onboarding and chat retries). */
  ownerAskedToWork(): void {
    this.lastPlanAt.clear();
    for (const state of this.onboarding.values()) state.retryAt = 0;
    this.cooldowns.delete('chat');
  }
  onboardRetryAt(campaignId: string): number {
    return this.onboarding.get(campaignId)?.retryAt ?? 0;
  }
}

export const HOUR_MS = 3_600_000;
export const MINUTE_MS = 60_000;

export const ALL_GROUPS: ToolGroup[] = ['browser', 'research', 'memory', 'tasks', 'selling', 'files', 'accounts', 'human', 'control'];
export const ONBOARD_GROUPS: ToolGroup[] = ['research', 'memory', 'tasks', 'selling', 'files', 'human', 'control'];
export const CHAT_GROUPS: ToolGroup[] = ['memory', 'tasks', 'selling', 'files', 'research', 'human', 'control'];
export const REVIEW_GROUPS: ToolGroup[] = ['selling', 'memory', 'tasks', 'research', 'human', 'control'];
export const LEARN_GROUPS: ToolGroup[] = ['research', 'memory', 'browser', 'control'];

export const ONBOARD_STEPS = 25;
export const CHAT_STEPS = 10;
export const REVIEW_STEPS = 20;
/** The shortened review that plans new work when the backlog is empty. */
export const PLAN_STEPS = 12;
export const LEARN_STEPS = 20;

/** Retry a review or learning sprint that ended in an infrastructure error after this long. */
export const ERROR_COOLDOWN_MS = 30 * MINUTE_MS;

/** Was the run cut short by something other than its own work (switch-off, shutdown, budget)? */
export function interrupted(report: AgentRunReport): boolean {
  return report.aborted === 'disabled' || report.aborted === 'shutdown' || report.result.outcome === 'budget';
}

export async function emitLog(deps: Pick<Deps, 'bus'>, title: string, level: EventLevel, campaignId: string | null, data: Record<string, unknown> = {}): Promise<void> {
  await deps.bus.emit({ type: 'log', level, campaignId, title, data });
}

export async function emitTask(deps: Pick<Deps, 'bus'>, task: Task, title: string, runId: string | null = null): Promise<void> {
  await deps.bus.emit({ type: 'task.updated', campaignId: task.campaignId, runId, title, data: { task } });
}

/** "14:05 UTC" today, "Dec 16 14:05 UTC" on another day. */
export function when(date: Date, now: Date): string {
  const time = `${date.toISOString().slice(11, 16)} UTC`;
  if (date.toISOString().slice(0, 10) === now.toISOString().slice(0, 10)) return time;
  const day = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${day} ${time}`;
}

/** "2026-12-15 14:05 UTC". */
export function stamp(iso: string | Date): string {
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function campaignLabel(c: Campaign): string {
  return `"${c.name}"`;
}
