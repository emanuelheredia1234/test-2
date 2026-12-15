import { Router } from 'express';
import { z } from 'zod';
import type { RunDetail } from '../../../shared/api';
import type { Task, TaskStatus } from '../../../shared/types';
import { TASK_KINDS } from '../../../shared/types';
import type { TaskPatch } from '../../db/repos';
import { notFound } from '../../util/errors';
import { truncate } from '../../util/misc';
import type { HttpContext } from '../context';
import { idParam, idString, isoDateOrNull, oneOf, parseBody, queryInt, queryList, queryString } from '../validate';

const TASK_STATUSES: readonly TaskStatus[] = ['todo', 'in_progress', 'blocked', 'done', 'failed', 'cancelled'];
const FINISHED: readonly TaskStatus[] = ['done', 'failed', 'cancelled'];

const title = z.string().trim().min(1, 'Give the task a title').max(200);
const fields = {
  description: z.string().max(10_000).optional(),
  kind: oneOf(TASK_KINDS).optional(),
  priority: z.number().int().min(0).max(100).optional(),
  notBefore: isoDateOrNull.optional(),
};

const createBody = z.object({ campaignId: idString, title, ...fields });
const patchBody = z.object({ title: title.optional(), ...fields, status: oneOf(TASK_STATUSES).optional() });

/** /api/tasks/*, /api/runs/*. */
export function taskRoutes(ctx: HttpContext): Router {
  const { deps } = ctx;
  const router = Router();

  const announce = async (task: Task, title: string): Promise<void> => {
    await deps.bus.emit({ type: 'task.updated', level: 'info', campaignId: task.campaignId, title, data: { task } });
  };

  router.get('/tasks', async (req, res) => {
    res.json(
      await deps.repos.tasks.list({
        campaignId: queryString(req, 'campaignId', 64),
        status: queryList(req, 'status', TASK_STATUSES),
        limit: queryInt(req, 'limit', { min: 1, max: 1000 }),
      }),
    );
  });

  router.post('/tasks', async (req, res) => {
    const body = parseBody(createBody, req.body);
    if (!(await deps.repos.campaigns.get(body.campaignId))) throw notFound('Campaign not found');
    const task = await deps.repos.tasks.create({ ...body, createdBy: 'owner' });
    await announce(task, `You added a task: ${truncate(task.title, 120)}`);
    deps.supervisor.wake();
    res.json(task);
  });

  router.patch('/tasks/:id', async (req, res) => {
    const before = await deps.repos.tasks.get(idParam(req));
    if (!before) throw notFound('Task not found');
    const body = parseBody(patchBody, req.body);
    const patch: TaskPatch = { ...body };
    if (body.status && body.status !== before.status) {
      if (FINISHED.includes(body.status)) patch.finishedAt = new Date();
      if (body.status === 'todo') {
        patch.finishedAt = null;
        patch.blockedReason = null;
      }
    }
    const task = await deps.repos.tasks.update(before.id, patch);
    if (!task) throw notFound('Task not found');
    const changed = body.status && body.status !== before.status ? ` (now ${task.status.replace('_', ' ')})` : '';
    await announce(task, `You updated the task: ${truncate(task.title, 120)}${changed}`);
    if (task.status === 'todo') deps.supervisor.wake();
    res.json(task);
  });

  router.delete('/tasks/:id', async (req, res) => {
    const task = await deps.repos.tasks.get(idParam(req));
    if (!task) throw notFound('Task not found');
    await deps.repos.tasks.delete(task.id);
    await deps.bus.emit({
      type: 'task.updated',
      level: 'info',
      campaignId: task.campaignId,
      title: `You deleted the task: ${truncate(task.title, 120)}`,
      data: { task, deleted: true },
    });
    res.json({ ok: true });
  });

  router.get('/runs', async (req, res) => {
    res.json(
      await deps.repos.runs.list({
        campaignId: queryString(req, 'campaignId', 64),
        taskId: queryString(req, 'taskId', 64),
        limit: queryInt(req, 'limit', { min: 1, max: 500 }),
      }),
    );
  });

  router.get('/runs/:id', async (req, res) => {
    const run = await deps.repos.runs.get(idParam(req));
    if (!run) throw notFound('Run not found');
    const [task, steps] = await Promise.all([run.taskId ? deps.repos.tasks.get(run.taskId) : null, deps.repos.runs.steps(run.id)]);
    const detail: RunDetail = { run, task, steps };
    res.json(detail);
  });

  return router;
}
