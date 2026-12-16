import type { AgentPhase, AgentStatus, BrowserControl, ChatMessage, HelpRequest } from '../../shared/types';
import type { Deps } from '../deps';
import { createLogger } from '../util/log';
import { errorMessage, Mutex, startOfUtcDay, truncate } from '../util/misc';
import { runChat } from './cycles/chat';
import { type AgentRunReport, type AgentRunRequest, type CycleEnv, CycleInterrupted, emitLog, ScheduleMemo, when } from './cycles/env';
import { closeHelp, reconcileBlocked } from './cycles/help';
import { runLearning } from './cycles/learning';
import { runOnboarding } from './cycles/onboarding';
import { runReview } from './cycles/review';
import { RunSlot } from './cycles/run-slot';
import { decide, describeWork, type Work } from './cycles/schedule';
import { runTask } from './cycles/task';
import { runLoop } from './loop';
import { seedPlaybook } from './seed';
import type { Supervisor } from './types';

const log = createLogger('supervisor');

export interface SupervisorTiming {
  /** Wall-clock cap of one run; the run is aborted (outcome `stopped`) when it is reached. */
  runCapMs: number;
  /** How often to re-check while no provider key is configured. */
  noProviderMs: number;
  /** Longest single sleep: state is re-checked at least this often even without wake(). */
  maxSleepMs: number;
  /** Backoff after a failing cycle: doubles from min up to max. */
  errorBackoffMinMs: number;
  errorBackoffMaxMs: number;
}

export const DEFAULT_TIMING: SupervisorTiming = {
  runCapMs: 45 * 60_000,
  noProviderMs: 60_000,
  maxSleepMs: 15 * 60_000,
  errorBackoffMinMs: 5_000,
  errorBackoffMaxMs: 5 * 60_000,
};

export interface SupervisorOverrides {
  /** Tests inject a fake loop. */
  runLoop?: typeof runLoop;
  now?: () => Date;
  timing?: Partial<SupervisorTiming>;
}

export function createSupervisor(deps: Deps, overrides: SupervisorOverrides = {}): Supervisor {
  const core = new SupervisorCore(deps, overrides);
  return {
    start: () => core.start(),
    shutdown: () => core.shutdown(),
    enable: () => core.enable(),
    disable: () => core.disable(),
    stopRun: () => core.stopRun(),
    wake: () => core.wake(),
    runNow: () => core.runNow(),
    status: () => core.status(),
    onOwnerMessage: (message: ChatMessage) => core.onOwnerMessage(message),
    onHelpClosed: (help: HelpRequest) => core.onHelpClosed(help),
  };
}

const usd = (n: number) => `$${n.toFixed(2)}`;
/**
 * AgentStatus.detail is shown next to the phase's own label ("Switched off", "Starting up", "Waiting for you"...), so
 * it says what is going on or what to do, without repeating the phase.
 */
const OFF_DETAIL = 'Turn the agent on to let it work.';

class SupervisorCore {
  private readonly now: () => Date;
  private readonly timing: SupervisorTiming;
  private readonly slot: RunSlot;
  private readonly memo = new ScheduleMemo();
  private readonly taskLock = new Mutex();
  private readonly statusLock = new Mutex();
  private started = false;
  private stopping = false;
  private loopDone: Promise<void> = Promise.resolve();
  private enabled: boolean | null = null;
  private phase: AgentPhase = 'stopped';
  private detail = 'The agent loop has not started.';
  private nextWakeAt: Date | null = null;
  private lastError: string | null = null;
  private errorStreak = 0;
  /** Aborted by disable() and shutdown(): ends the work of the current cycle. */
  private work: AbortController | null = null;
  private sleeper: (() => void) | null = null;
  private wakePending = false;
  private control: BrowserControl;
  private readonly unsubscribe: (() => void)[] = [];

  constructor(
    private readonly deps: Deps,
    overrides: SupervisorOverrides,
  ) {
    this.now = overrides.now ?? (() => new Date());
    this.timing = { ...DEFAULT_TIMING, ...overrides.timing };
    this.slot = new RunSlot(deps, overrides.runLoop ?? runLoop, this.timing.runCapMs, () => this.publish());
    this.control = deps.browser.control();
  }

  // ───────────────────────────────────────────── public API

  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubscribe.push(
      this.deps.settings.onChange(() => this.wake()),
      this.deps.browser.onStatus((s) => {
        if (s.control === this.control) return;
        this.control = s.control;
        this.publish();
      }),
      this.deps.bus.subscribe((e) => this.slot.track(e.type, e.runId, e.data)),
    );
    this.setPhase('starting', 'Getting ready to work.', null);
    this.loopDone = this.main().catch((err) => log.error('the supervisor loop crashed', err));
  }

  async shutdown(): Promise<void> {
    if (!this.stopping) {
      this.stopping = true;
      this.work?.abort('shutdown');
      this.slot.abort('shutdown');
      this.sleeper?.();
      for (const off of this.unsubscribe.splice(0)) off();
    }
    await this.loopDone;
    this.phase = 'stopped';
    this.detail = 'The server is shutting down.';
    this.nextWakeAt = null;
    // Let queued status events finish before the caller closes the database.
    await this.statusLock.run(async () => undefined);
  }

  async enable(): Promise<AgentStatus> {
    await this.deps.repos.kv.set('agent', { enabled: true });
    this.enabled = true;
    if (this.started && !this.stopping && this.phase === 'stopped') this.setPhase('starting', 'Switched on. Getting ready to work.', null);
    this.wake();
    return this.status();
  }

  async disable(): Promise<AgentStatus> {
    this.enabled = false;
    this.work?.abort('disabled');
    this.slot.abort('disabled');
    await this.deps.repos.kv.set('agent', { enabled: false });
    if (this.started) this.setPhase('stopped', OFF_DETAIL, null);
    this.wake();
    return this.status();
  }

  async stopRun(): Promise<AgentStatus> {
    this.slot.abort('owner');
    return this.status();
  }

  wake(): void {
    if (this.sleeper) this.sleeper();
    else this.wakePending = true;
  }

  /**
   * "Start the next task now": besides waking the loop, tasks waiting out a retry delay become runnable and the
   * pacing waits are forgotten, so the agent really starts something if anything can be done.
   */
  async runNow(): Promise<AgentStatus> {
    const active = (await this.deps.repos.campaigns.list()).filter((c) => c.status === 'active').map((c) => c.id);
    const cleared = await this.taskLock.run(() => this.deps.repos.tasks.clearWaits(active));
    this.memo.ownerAskedToWork();
    if (cleared > 0) log.info(`the owner asked for work now: ${cleared} waiting ${cleared === 1 ? 'task is' : 'tasks are'} runnable again`);
    this.wake();
    return this.status();
  }

  onOwnerMessage(_message: ChatMessage): void {
    // A running loop shows the message to the model in its next step; otherwise the next cycle answers it.
    this.wake();
  }

  async onHelpClosed(help: HelpRequest): Promise<void> {
    await this.taskLock.run(() => closeHelp(this.deps, help, this.now()));
    this.wake();
    this.publish();
  }

  async status(): Promise<AgentStatus> {
    const { settings, brain, repos, browser } = this.deps;
    const [current, spent, openHelp, enabled] = await Promise.all([
      settings.get(),
      brain.spentToday().catch(() => 0),
      repos.help.openCount().catch(() => 0),
      this.isEnabled(),
    ]);
    const control = browser.control();
    const a = this.slot.current;
    let phase = this.phase;
    let detail = this.detail;
    if (a && control === 'human' && a.groups.includes('browser')) {
      phase = 'waiting_human';
      detail = `Paused while you control the browser (${a.title}).`;
    }
    return {
      phase,
      detail,
      enabled,
      currentRun: a?.run ?? null,
      currentTask: a?.task ?? null,
      control,
      spentTodayUsd: spent,
      dailyBudgetUsd: current.dailyBudgetUsd,
      nextWakeAt: this.nextWakeAt?.toISOString() ?? null,
      lastError: this.lastError,
      openHelp,
    };
  }

  // ───────────────────────────────────────────── the loop

  private async main(): Promise<void> {
    await this.boot();
    while (!this.stopping) {
      let pauseMs: number;
      try {
        pauseMs = await this.cycle();
        if (this.errorStreak > 0 || this.lastError) {
          this.errorStreak = 0;
          this.lastError = null;
          this.publish();
        }
      } catch (err) {
        if (this.stopping) break;
        pauseMs = err instanceof CycleInterrupted ? 0 : this.onCycleError(err);
      } finally {
        this.work = null;
      }
      if (this.stopping) break;
      await this.sleep(pauseMs);
    }
  }

  /** Crash recovery, playbook seeding and the persisted on/off switch; retried with backoff until it succeeds. */
  private async boot(): Promise<void> {
    const { repos, config } = this.deps;
    while (!this.stopping) {
      try {
        const runs = await repos.runs.markInterrupted();
        const tasks = await repos.tasks.resetInProgress();
        if (runs + tasks > 0) {
          log.info(`recovered after a restart: ${runs} interrupted run(s), ${tasks} task(s) back in the queue`);
          await emitLog(this.deps, `Recovered after a restart: ${runs} interrupted run(s), ${tasks} task(s) back in the queue`, 'warn', null, { runs, tasks });
        }
        await seedPlaybook(this.deps);
        await this.taskLock.run(() => reconcileBlocked(this.deps, this.now()));
        if (this.enabled === null) {
          const stored = await repos.kv.get<{ enabled?: unknown }>('agent');
          this.enabled = typeof stored?.enabled === 'boolean' ? stored.enabled : config.agentAutostart;
        }
        return;
      } catch (err) {
        await this.sleep(this.onCycleError(err));
      }
    }
  }

  /** Decide the phase and do the next piece of work. Returns how long to sleep afterwards. */
  private async cycle(): Promise<number> {
    const { deps } = this;
    const settings = await deps.settings.get();
    if (!this.enabled) {
      this.setPhase('stopped', OFF_DETAIL, null);
      return this.timing.maxSleepMs;
    }
    if ((await deps.brain.providers()).length === 0) {
      const ai = await deps.brain.aiStatus();
      const detail =
        ai.active === 'replit'
          ? 'Replit AI is selected but not available to this app: turn on Replit AI Integrations in Replit, or switch to your own API keys in Settings.'
          : ai.replit.available
            ? 'Your own API keys are selected but none is saved: add a key, or switch to Replit AI in Settings (billed to your Replit credits), so the agent can think.'
            : 'Add an Anthropic, OpenAI or Google API key in Settings so the agent can think.';
      this.setPhase('no_provider', detail, this.at(this.timing.noProviderMs));
      return this.timing.noProviderMs;
    }
    const spent = await deps.brain.spentToday();
    if (spent >= settings.dailyBudgetUsd) {
      const now = this.now();
      const tomorrow = new Date(startOfUtcDay(now).getTime() + 86_400_000);
      this.setPhase(
        'budget_exhausted',
        `Today's model budget is used up (${usd(spent)} of ${usd(settings.dailyBudgetUsd)}). Work resumes at 00:00 UTC, or sooner if you raise the budget.`,
        tomorrow,
      );
      return Math.min(tomorrow.getTime() - now.getTime(), this.timing.maxSleepMs);
    }
    const campaigns = (await deps.repos.campaigns.list()).filter((c) => c.status === 'active');
    if (campaigns.length === 0) {
      this.setPhase('no_campaign', 'Add a product, or switch a paused campaign back on, to give the agent something to sell.', null);
      return this.timing.maxSleepMs;
    }

    this.work = new AbortController();
    const env = this.env(this.work.signal);
    const next = await decide(env, campaigns, settings);
    if (next.kind === 'rest') {
      // Answers that arrived while nobody listened unblock tasks: decide again right away.
      if ((await this.taskLock.run(() => reconcileBlocked(deps, this.now()))) > 0) return 0;
      this.setPhase(next.phase, next.detail, next.wakeAt);
      if (!next.wakeAt) return this.timing.maxSleepMs;
      return Math.max(1000, Math.min(next.wakeAt.getTime() - this.now().getTime(), this.timing.maxSleepMs));
    }
    this.setPhase('working', describeWork(next), null);
    await this.perform(env, next);
    const pause = settings.idleSeconds * 1000;
    if (pause > 0) this.setPhase('idle', 'Short pause before the next run.', this.at(pause));
    return pause;
  }

  private async perform(env: CycleEnv, work: Work): Promise<void> {
    switch (work.kind) {
      case 'onboard':
        return runOnboarding(env, work.campaign);
      case 'chat':
        return runChat(env, work.campaign, work.messages);
      case 'review':
        return runReview(env, work.campaign, work.since, work.mode);
      case 'learn':
        return runLearning(env, work.campaign);
      case 'task':
        return runTask(env, work.campaign, work.task);
    }
  }

  private env(signal: AbortSignal): CycleEnv {
    return {
      deps: this.deps,
      now: this.now,
      signal,
      memo: this.memo,
      taskLock: this.taskLock,
      runAgent: (req) => this.runAgent(req, signal),
    };
  }

  /** One agent run as the current run: abortable by stopRun/disable/shutdown and capped in wall-clock time. */
  private async runAgent(req: AgentRunRequest, workSignal: AbortSignal): Promise<AgentRunReport> {
    if (workSignal.aborted || this.stopping) throw new CycleInterrupted();
    return this.slot.run(req);
  }

  // ───────────────────────────────────────────── sleeping, phases, errors

  /** Sleep that wake() and shutdown() end early. A wake() that arrives while awake skips the next sleep. */
  private sleep(ms: number): Promise<void> {
    if (this.wakePending || this.stopping) {
      this.wakePending = false;
      return Promise.resolve();
    }
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.sleeper === done) this.sleeper = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.sleeper = done;
    });
  }

  private onCycleError(err: unknown): number {
    this.errorStreak++;
    const message = truncate(errorMessage(err), 500);
    const delay = Math.min(this.timing.errorBackoffMinMs * 2 ** (this.errorStreak - 1), this.timing.errorBackoffMaxMs);
    log.error(`supervisor cycle failed (${this.errorStreak} in a row)`, err);
    if (message !== this.lastError) void emitLog(this.deps, `Agent loop error: ${truncate(message, 160)}`, 'error', null, { message });
    this.lastError = message;
    const resume = this.at(delay);
    this.setPhase('error', `Something went wrong; retrying at ${when(resume, this.now())}.`, resume);
    return delay;
  }

  private at(ms: number): Date {
    return new Date(this.now().getTime() + ms);
  }

  private async isEnabled(): Promise<boolean> {
    if (this.enabled !== null) return this.enabled;
    const stored = await this.deps.repos.kv.get<{ enabled?: unknown }>('agent').catch(() => null);
    return typeof stored?.enabled === 'boolean' ? stored.enabled : this.deps.config.agentAutostart;
  }

  private setPhase(phase: AgentPhase, detail: string, nextWakeAt: Date | null): void {
    if (phase === this.phase && detail === this.detail && nextWakeAt?.getTime() === this.nextWakeAt?.getTime()) return;
    this.phase = phase;
    this.detail = detail;
    this.nextWakeAt = nextWakeAt;
    this.publish();
  }

  /** Emit the current status as an ephemeral `agent.status` event (in order, never throwing). */
  private publish(): void {
    void this.statusLock
      .run(async () => {
        const status = await this.status();
        this.deps.bus.ephemeral('agent.status', { ...status });
      })
      .catch((err) => log.warn('could not publish the agent status', errorMessage(err)));
  }
}
