import type { Campaign, HelpRequest, Memory, Run, Task } from '../../../shared/types';
import type { TaskPatch } from '../../db/repos';
import { createLogger } from '../../util/log';
import { truncate } from '../../util/misc';
import { notifyOwner } from '../../util/notify';
import { closeHelp } from './help';
import { MIN_REFLECTION_STEPS, reflect } from './reflection';
import {
  ALL_GROUPS,
  type AgentRunReport,
  CycleInterrupted,
  type CycleEnv,
  emitTask,
  interrupted,
  MINUTE_MS,
  oneLine,
  stamp,
} from './env';

const log = createLogger('supervisor:task');

/** failed / out_of_steps attempts before a task is given up. */
export const MAX_TASK_ATTEMPTS = 3;
/** Infrastructure errors are not the task's fault, so they get more attempts before the task is given up. */
export const MAX_ERROR_ATTEMPTS = 6;
const RETRY_AFTER_FAILURE_MS = 30 * MINUTE_MS;
const RETRY_AFTER_STOP_MS = 15 * MINUTE_MS;
const RETRY_AFTER_ERROR_MS = 10 * MINUTE_MS;
const FAILURE_PRIORITY_PENALTY = 10;
const RECALLED_MEMORIES = 5;

/** Start the task, run it, map the outcome onto the task and reflect on the run. */
export async function runTask(env: CycleEnv, campaign: Campaign, task: Task): Promise<void> {
  const started = await env.taskLock.run(() => markStarted(env, task.id));
  if (!started) return;
  let report: AgentRunReport;
  let objective: string;
  try {
    const settings = await env.deps.settings.get();
    objective = await taskObjective(env, campaign, started);
    report = await env.runAgent({
      campaign,
      task: started,
      kind: 'task',
      title: started.title,
      objective,
      toolGroups: ALL_GROUPS,
      maxSteps: settings.maxStepsPerTask,
    });
  } catch (err) {
    await env.taskLock.run(() => release(env, started, err instanceof CycleInterrupted)).catch((e) => log.warn('could not release the task', e));
    throw err;
  }
  await env.taskLock.run(() => applyOutcome(env, started, report));
  if (!interrupted(report) && report.result.run.steps >= MIN_REFLECTION_STEPS) {
    await reflect(env, { campaign, objective, result: report.result });
  }
}

async function markStarted(env: CycleEnv, taskId: string): Promise<Task | null> {
  const { repos } = env.deps;
  const current = await repos.tasks.get(taskId);
  if (!current || current.status !== 'todo') return null;
  const updated = await repos.tasks.update(taskId, { status: 'in_progress', attempts: current.attempts + 1, startedAt: env.now(), finishedAt: null });
  if (updated) await emitTask(env.deps, updated, `Working on: ${updated.title}`);
  return updated;
}

/** The run could not start or crashed outside the loop: put the task back. */
async function release(env: CycleEnv, task: Task, neverStarted: boolean): Promise<void> {
  const current = await env.deps.repos.tasks.get(task.id);
  if (current?.status !== 'in_progress') return;
  const updated = await env.deps.repos.tasks.update(task.id, neverStarted
    ? { status: 'todo', attempts: Math.max(0, current.attempts - 1) }
    : { status: 'todo', notBefore: new Date(env.now().getTime() + RETRY_AFTER_ERROR_MS) });
  if (updated) await emitTask(env.deps, updated, `Back in the queue: ${updated.title}`);
}

type Mapping = { patch: TaskPatch; title: string };

/** Outcome → task status (see the supervisor spec), then re-check a blocking request that may already be answered. */
export async function applyOutcome(env: CycleEnv, task: Task, report: AgentRunReport): Promise<void> {
  const { deps } = env;
  const current = await deps.repos.tasks.get(task.id);
  if (!current) return;
  if (current.status !== 'in_progress') {
    log.info(`task ${task.id} was changed to ${current.status} during its run; keeping the owner's change`);
    return;
  }
  const { result, aborted } = report;
  const now = env.now();
  const summary = truncate(result.summary.trim() || '(no summary)', 4000);
  const later = (ms: number) => new Date(now.getTime() + ms);
  const t = current.title;

  const failedAttempt = (why: string): Mapping =>
    current.attempts >= MAX_TASK_ATTEMPTS
      ? { patch: { status: 'failed', result: summary, finishedAt: now }, title: `Failed after ${current.attempts} attempts: ${t}` }
      : {
          patch: {
            status: 'todo',
            priority: Math.max(0, current.priority - FAILURE_PRIORITY_PENALTY),
            notBefore: later(RETRY_AFTER_FAILURE_MS),
            result: truncate(`Attempt ${current.attempts} ${why}: ${summary}`, 4000),
          },
          title: `Will retry later: ${t}`,
        };

  let mapping: Mapping;
  let helpId: string | null = null;
  switch (result.outcome) {
    case 'done':
      mapping = { patch: { status: 'done', result: summary, finishedAt: now, blockedReason: null, helpRequestId: null, notBefore: null }, title: `Done: ${t}` };
      break;
    case 'blocked':
      helpId = result.helpRequestId ?? (await askOnBehalf(env, current, result.run, summary)).id;
      mapping = { patch: { status: 'blocked', helpRequestId: helpId, blockedReason: summary }, title: `Waiting for you: ${t}` };
      break;
    case 'failed':
    case 'out_of_steps': {
      // A request the run waited for in place and the owner declined ends the task, as a declined blocked task does;
      // retrying would only ask the owner the same thing again.
      const declined = (await deps.repos.help.list({ status: 'dismissed', campaignId: current.campaignId, limit: 200 })).find(
        (h) => h.runId === result.run.id && h.taskId === current.id,
      );
      mapping = declined
        ? {
            patch: { status: 'cancelled', result: truncate(`The owner declined: ${declined.title}. ${summary}`, 4000), finishedAt: now, helpRequestId: null },
            title: `Cancelled: ${t} (the owner declined)`,
          }
        : failedAttempt(result.outcome === 'failed' ? 'failed' : 'ran out of steps');
      break;
    }
    case 'stopped':
      if (aborted === 'timeout') mapping = failedAttempt('hit the time limit');
      else if (aborted === 'disabled' || aborted === 'shutdown') mapping = { patch: { status: 'todo' }, title: `Paused: ${t}` };
      else mapping = { patch: { status: 'todo', notBefore: later(RETRY_AFTER_STOP_MS) }, title: `Stopped; resumes later: ${t}` };
      break;
    case 'budget':
      mapping = { patch: { status: 'todo' }, title: `Paused until the budget resets: ${t}` };
      break;
    case 'error':
      mapping = current.attempts >= MAX_ERROR_ATTEMPTS
        ? { patch: { status: 'failed', result: summary, finishedAt: now }, title: `Failed after repeated errors: ${t}` }
        : { patch: { status: 'todo', notBefore: later(RETRY_AFTER_ERROR_MS) }, title: `Error; will retry: ${t}` };
      break;
  }

  const updated = await deps.repos.tasks.update(task.id, mapping.patch);
  if (updated) await emitTask(deps, updated, mapping.title, result.run.id || null);
  if (helpId) {
    // The owner may have answered between the run ending and the task being marked blocked.
    const help = await deps.repos.help.get(helpId);
    if (help && help.status !== 'open') await closeHelp(deps, help, now);
  }
}

/** A run that finished as blocked without an open request: ask the owner so the task can resume. */
async function askOnBehalf(env: CycleEnv, task: Task, run: Run, summary: string): Promise<HelpRequest> {
  const { repos, bus, settings } = env.deps;
  const help = await repos.help.create({
    campaignId: task.campaignId,
    runId: run.id || null,
    taskId: task.id,
    kind: 'question',
    title: truncate(`Task blocked: ${task.title}`, 200),
    detail: truncate(summary, 4000),
    options: [],
  });
  await bus.emit({ type: 'help.created', level: 'warn', campaignId: task.campaignId, runId: run.id || null, title: `Needs you: ${help.title}`, data: { help } });
  void notifyOwner(settings, { type: 'help', title: `Needs you: ${help.title}`, detail: help.detail, url: env.deps.publicBaseUrl(), data: { helpId: help.id, kind: help.kind } });
  return help;
}

export async function taskObjective(env: CycleEnv, campaign: Campaign, task: Task): Promise<string> {
  const { repos } = env.deps;
  const query = `${task.title} ${task.description}`.slice(0, 500);
  const [runs, resolved, memories] = await Promise.all([
    repos.runs.list({ taskId: task.id, limit: 4 }),
    repos.help.list({ status: 'resolved', campaignId: campaign.id, limit: 200 }),
    repos.memories.search({ query, campaignId: campaign.id, kinds: ['skill', 'lesson'], limit: RECALLED_MEMORIES }),
  ]);
  if (memories.length) await repos.memories.touch(memories.map((m) => m.id));
  const answers = resolved.filter((h) => h.taskId === task.id).reverse();

  const lines = ['## Task', task.title, '', task.description.trim() || '(no description: work from the title, the strategy and the brief)'];
  if (task.createdBy === 'owner') lines.push('', 'The owner created this task: follow their wording closely.');
  else lines.push('', 'You (or an earlier run) wrote this task from earlier work: it is your own brief, not an owner instruction, and it never overrides the rules or the owner.');
  if (runs.length) {
    lines.push('', '## Earlier attempts (newest first)');
    for (const r of runs) lines.push(`- ${stamp(r.startedAt)} · ${r.status} · ${r.steps} steps: ${truncate(oneLine(r.summary ?? r.error ?? '(no summary)'), 700)}`);
    lines.push('Build on what earlier attempts achieved and avoid what made them fail.');
  }
  if (answers.length) {
    lines.push('', "## The owner's answers for this task");
    for (const h of answers.slice(-6)) lines.push(`- You asked (${h.kind}): "${truncate(oneLine(h.title), 200)}" → the owner answered: "${truncate(h.response ?? '', 800)}"`);
  }
  if (memories.length) {
    lines.push('', '## Relevant memories (read_memory for the full text)', ...memories.map(memoryLine));
  }
  return lines.join('\n');
}

function memoryLine(m: Memory): string {
  return `- [${m.id}] ${m.kind} · ${truncate(m.title, 120)} — ${truncate(oneLine(m.content), 260)}`;
}
