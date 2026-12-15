import type { HelpRequest, Task } from '../../../shared/types';
import type { Deps } from '../../deps';
import { truncate } from '../../util/misc';
import { upsertMemory } from '../tools/index';
import { emitTask, oneLine } from './env';

type HelpDeps = Pick<Deps, 'repos' | 'bus'>;

/** Priority added to a task when the owner answers the request it was waiting for. */
const UNBLOCK_BUMP = 10;

async function taskFor(deps: HelpDeps, help: HelpRequest): Promise<Task | null> {
  if (help.taskId) {
    const task = await deps.repos.tasks.get(help.taskId);
    if (task) return task;
  }
  const blocked = await deps.repos.tasks.list({ campaignId: help.campaignId ?? undefined, status: ['blocked'], limit: 500 });
  return blocked.find((t) => t.helpRequestId === help.id) ?? null;
}

/** Is the run that asked still running (and waiting for the answer in place)? */
async function askerStillRunning(deps: HelpDeps, help: HelpRequest): Promise<boolean> {
  if (!help.runId) return false;
  const run = await deps.repos.runs.get(help.runId);
  return run?.status === 'running';
}

/**
 * Apply an owner's answer to the work that waited for it. Resolved: the blocked task returns to the queue with a
 * priority bump (or, for a question asked outside a task, a follow-up task carries the answer). Dismissed: the
 * blocked task is cancelled and a fact memory records the refusal so planning avoids it.
 * Call under the task lock.
 */
export async function closeHelp(deps: HelpDeps, help: HelpRequest, now: Date): Promise<void> {
  if (help.status === 'open') return;
  const task = await taskFor(deps, help);
  if (help.status === 'resolved') {
    if (task?.status === 'blocked') {
      const updated = await deps.repos.tasks.update(task.id, {
        status: 'todo',
        priority: Math.min(100, task.priority + UNBLOCK_BUMP),
        helpRequestId: null,
        blockedReason: null,
        notBefore: null,
      });
      if (updated) await emitTask(deps, updated, `Unblocked: ${updated.title} (the owner answered)`);
    } else if (!task && help.campaignId && !(await askerStillRunning(deps, help))) {
      await followUp(deps, help);
    }
    return;
  }

  if (task?.status === 'blocked') {
    const updated = await deps.repos.tasks.update(task.id, {
      status: 'cancelled',
      finishedAt: now,
      result: `The owner declined: ${truncate(help.title, 300)}`,
      helpRequestId: null,
    });
    if (updated) await emitTask(deps, updated, `Cancelled: ${updated.title} (the owner declined)`);
  }
  const about = task ? ` while working on the task "${truncate(task.title, 200)}"` : '';
  await upsertMemory(deps, {
    campaignId: help.campaignId,
    kind: 'fact',
    title: `Owner declined: ${truncate(help.title, 160)}`,
    content: `On ${now.toISOString().slice(0, 10)} the owner declined the ${help.kind} request "${truncate(help.title, 300)}"${about}.${
      help.detail.trim() ? ` The request said: ${truncate(oneLine(help.detail), 600)}` : ''
    } Do not ask for this again or plan work that depends on it unless the owner brings it up.`,
    tags: ['owner', 'declined', help.kind],
    importance: 4,
    source: 'owner',
    createdBy: 'agent',
  });
}

/** An answer to a question asked outside any task (onboarding, review, chat) becomes a task so it is acted on. */
async function followUp(deps: HelpDeps, help: HelpRequest): Promise<void> {
  const task = await deps.repos.tasks.create({
    campaignId: help.campaignId!,
    title: truncate(`Act on the owner's answer: ${help.title}`, 200),
    description: [
      `You asked the owner (${help.kind}): "${truncate(help.title, 300)}"`,
      help.detail.trim() ? `Details you gave: ${truncate(oneLine(help.detail), 1000)}` : '',
      `The owner answered: "${truncate(help.response ?? '', 2000)}"`,
      'Act on the answer: record lasting facts with save_memory (kind fact), update the strategy or the backlog if it changes the plan, and do the work it unblocks.',
    ]
      .filter(Boolean)
      .join('\n'),
    kind: 'other',
    priority: 75,
    createdBy: 'system',
  });
  await emitTask(deps, task, `New task: ${task.title}`);
}

/** Blocked tasks whose help request was answered while nobody listened (e.g. during a restart). Returns how many were fixed. */
export async function reconcileBlocked(deps: HelpDeps, now: Date): Promise<number> {
  const blocked = await deps.repos.tasks.list({ status: ['blocked'], limit: 500 });
  let fixed = 0;
  for (const task of blocked) {
    if (!task.helpRequestId) continue;
    const help = await deps.repos.help.get(task.helpRequestId);
    if (!help || help.status === 'open') continue;
    await closeHelp(deps, help, now);
    fixed++;
  }
  return fixed;
}
