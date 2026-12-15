import type { Task, TaskKind, TaskStatus } from '../../../shared/types';
import { TASK_KINDS } from '../../../shared/types';
import { clamp } from '../../util/misc';
import type { AgentTool, ToolContext } from '../types';
import { clip, defineTool, fail, int, normalizeTitle, num, ok, params, shortDate, str } from './shared';

const OPEN: TaskStatus[] = ['todo', 'in_progress', 'blocked'];

function line(t: Task, current: Task | null): string {
  const extra = [
    t.notBefore && t.status === 'todo' && Date.parse(t.notBefore) > Date.now() ? `not before ${shortDate(t.notBefore)}` : '',
    t.attempts > 0 ? `${t.attempts} attempt${t.attempts === 1 ? '' : 's'}` : '',
    t.id === current?.id ? 'THIS RUN' : '',
  ].filter(Boolean);
  const outcome = t.result ?? t.blockedReason;
  return `[${t.id}] ${t.status} · p${t.priority} · ${t.kind} · ${t.title}${extra.length ? ` (${extra.join(', ')})` : ''}${
    outcome ? `\n   → ${clip(outcome.replace(/\s+/g, ' '), 220)}` : ''
  }`;
}

async function emitTask(ctx: ToolContext, task: Task, title: string): Promise<void> {
  await ctx.deps.bus.emit({ type: 'task.updated', campaignId: task.campaignId, runId: ctx.run.id, title, data: { task } });
}

const listTasks = defineTool<{ status?: TaskStatus | 'open' | 'all' }>({
  name: 'list_tasks',
  group: 'tasks',
  description: "List this campaign's task backlog, highest priority first. Default shows open tasks (todo, in progress, blocked).",
  parameters: params({ status: str('Which tasks to show (default "open").', ['open', 'all', 'todo', 'in_progress', 'blocked', 'done', 'failed', 'cancelled']) }),
  async run(args, ctx) {
    const status = args.status ?? 'open';
    const filter = status === 'all' ? undefined : status === 'open' ? OPEN : [status];
    const list = await ctx.deps.repos.tasks.list({ campaignId: ctx.campaign.id, status: filter, limit: 40 });
    if (list.length === 0) return ok(`No ${status === 'all' ? '' : `${status} `}tasks.`);
    return ok(`${list.length} task${list.length === 1 ? '' : 's'} (${status}):\n${list.map((t) => line(t, ctx.task)).join('\n')}`);
  },
});

const addTask = defineTool<{ title: string; description: string; kind?: TaskKind; priority?: number; delay_hours?: number }>({
  name: 'add_task',
  group: 'tasks',
  description:
    'Add a task to the backlog. Each task is later worked on in its own run that sees only the title and description, so write the description as a complete brief: the goal, the channel/site, what "done" looks like, links, ids of pages/links/memories to use. Priority 0-100 (higher runs sooner; 70+ for foundations and follow-ups that are due). delay_hours schedules it for later (follow-ups, re-checking replies, posting at a better time).',
  parameters: params(
    {
      title: str('Short imperative title, e.g. "Answer questions in r/smallbusiness about invoicing".'),
      description: str('Complete brief for the run that will do it.'),
      kind: str('Task kind.', TASK_KINDS),
      priority: int('0-100, default 50.'),
      delay_hours: num('Do not start before this many hours from now.'),
    },
    ['title', 'description'],
  ),
  async run(args, ctx) {
    const { repos } = ctx.deps;
    const title = args.title.trim().slice(0, 200);
    if (!title) return fail('The task needs a title.');
    const open = await repos.tasks.list({ campaignId: ctx.campaign.id, status: ['todo', 'in_progress', 'blocked'], limit: 500 });
    const dup = open.find((t) => normalizeTitle(t.title) === normalizeTitle(title));
    if (dup) return ok(`An open task with this title already exists: [${dup.id}] (${dup.status}, p${dup.priority}). Use update_task to change it.`);
    const delay = args.delay_hours && args.delay_hours > 0 ? clamp(args.delay_hours, 0, 24 * 90) : 0;
    const task = await repos.tasks.create({
      campaignId: ctx.campaign.id,
      title,
      description: args.description.trim().slice(0, 8000),
      kind: args.kind ?? 'other',
      priority: clamp(args.priority ?? 50, 0, 100),
      createdBy: 'agent',
      notBefore: delay > 0 ? new Date(Date.now() + delay * 3_600_000) : null,
    });
    await emitTask(ctx, task, `New task: ${task.title}`);
    return ok(`Added task [${task.id}] "${task.title}" (p${task.priority}${task.notBefore ? `, not before ${shortDate(task.notBefore)}` : ''}).`);
  },
});

const updateTask = defineTool<{
  id: string;
  title?: string;
  description?: string;
  priority?: number;
  status?: 'todo' | 'done' | 'cancelled';
  delay_hours?: number;
}>({
  name: 'update_task',
  group: 'tasks',
  description:
    'Change a task in the backlog: rewrite it, re-prioritise it, postpone it (delay_hours from now), mark it done (when you completed it in another way) or cancel it (no longer useful — say why in the description). The task of the current run is finished with finish, not with this tool.',
  parameters: params(
    {
      id: str('Task id.'),
      title: str('New title.'),
      description: str('New description.'),
      priority: int('0-100.'),
      status: str('New status.', ['todo', 'done', 'cancelled']),
      delay_hours: num('Postpone: not before this many hours from now (0 = now).'),
    },
    ['id'],
  ),
  async run(args, ctx) {
    const { repos } = ctx.deps;
    const task = await repos.tasks.get(args.id);
    if (!task || task.campaignId !== ctx.campaign.id) return fail(`No task ${args.id} in this campaign.`);
    if (task.id === ctx.task?.id && args.status) {
      return fail('This is the task you are working on now. Its status is set when you call finish.');
    }
    const now = new Date();
    const patch = {
      title: args.title?.trim() || undefined,
      description: args.description?.trim() || undefined,
      priority: args.priority === undefined ? undefined : clamp(args.priority, 0, 100),
      status: args.status,
      notBefore: args.delay_hours === undefined ? undefined : args.delay_hours > 0 ? new Date(now.getTime() + args.delay_hours * 3_600_000) : null,
      finishedAt: args.status === 'done' || args.status === 'cancelled' ? now : args.status === 'todo' ? null : undefined,
      helpRequestId: args.status ? null : undefined,
      blockedReason: args.status ? null : undefined,
    };
    const updated = await repos.tasks.update(task.id, patch);
    if (!updated) return fail(`Task ${args.id} could not be updated.`);
    await emitTask(ctx, updated, args.status ? `Task ${args.status === 'todo' ? 'reopened' : args.status}: ${updated.title}` : `Task updated: ${updated.title}`);
    return ok(`Updated: ${line(updated, ctx.task)}`);
  },
});

export const TASK_TOOLS: AgentTool[] = [listTasks, addTask, updateTask];
