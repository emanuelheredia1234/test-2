import { useEffect, useRef } from 'react';
import type { Run, Task } from '../../../../shared/types';
import { api } from '../../lib/api';
import { useResource, type Resource } from '../../lib/hooks';
import { useLiveEvent } from '../../lib/live';
import { upsertRun, upsertTask } from './workLogic';

export const TASK_LIMIT = 500;

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function isTask(v: unknown): v is Task {
  const t = obj(v);
  return !!t && typeof t.id === 'string' && typeof t.title === 'string' && typeof t.status === 'string';
}
function isRun(v: unknown): v is Run {
  const r = obj(v);
  return !!r && typeof r.id === 'string' && typeof r.status === 'string' && typeof r.startedAt === 'string';
}

function useLater(fn: () => void, ms: number): () => void {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ref = useRef(fn);
  useEffect(() => {
    ref.current = fn;
  });
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => ref.current(), ms);
  };
}

/** The backlog of one product; task changes arrive live, and a run starting or ending re-syncs it. */
export function useTasks(campaignId: string | undefined): Resource<Task[]> {
  const res = useResource<Task[]>(
    campaignId ? `tasks:${campaignId}` : null,
    (signal) => api.tasks.list({ campaignId, limit: TASK_LIMIT }, signal),
    { refreshMs: 60_000 },
  );
  const { mutate } = res;
  const resync = useLater(() => void res.reload(), 1200);
  useLiveEvent(['task.updated', 'run.started', 'run.finished', 'help.resolved'], (ev) => {
    if (ev.campaignId && campaignId && ev.campaignId !== campaignId) return;
    if (ev.type === 'task.updated') {
      const task = ev.data.task;
      if (!isTask(task) || (campaignId && task.campaignId !== campaignId)) return;
      if (ev.data.deleted === true) mutate((prev) => (prev ?? []).filter((t) => t.id !== task.id));
      else mutate((prev) => upsertTask(prev ?? [], task));
      return;
    }
    resync();
  });
  return res;
}

/** Recent runs (newest first). Runs starting and finishing are merged in from the live stream. */
export function useRuns(campaignId: string | undefined, limit: number): Resource<Run[]> {
  const res = useResource<Run[]>(
    campaignId ? `runs:${campaignId}:${limit}` : null,
    (signal) => api.runs.list({ campaignId, limit }, signal),
    { refreshMs: 60_000 },
  );
  const { mutate } = res;
  useLiveEvent(['run.started', 'run.finished'], (ev) => {
    const run = ev.data.run;
    if (!isRun(run) || (campaignId && run.campaignId && run.campaignId !== campaignId)) return;
    mutate((prev) => upsertRun(prev ?? [], run).slice(0, Math.max(limit, (prev ?? []).length)));
  });
  return res;
}
