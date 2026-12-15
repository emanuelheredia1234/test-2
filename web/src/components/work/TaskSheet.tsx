import { ArrowUpToLine, Ban, ChevronRight, Hand, Pencil, RotateCcw, CircleStop, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { Run, Task } from '../../../../shared/types';
import { api } from '../../lib/api';
import { formatDateTime, formatUsd, plural } from '../../lib/format';
import { useAsyncAction, useResource } from '../../lib/hooks';
import { live, useLive } from '../../lib/live';
import { toast } from '../../lib/toast';
import { Badge, TONE_TEXT } from '../ui/Badge';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { useConfirm } from '../ui/ConfirmDialog';
import { Markdown } from '../ui/Markdown';
import { RelativeTime } from '../ui/RelativeTime';
import { Sheet } from '../ui/Sheet';
import { Skeleton } from '../ui/Skeleton';
import { TaskForm, taskPatch } from './TaskForm';
import { formatDuration, isScheduled, priorityLabel, runDuration, runStatusView, TASK_KIND_LABEL, taskActions, taskStatusView } from './workLogic';

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink-3">{label}</dt>
      <dd className="text-sm text-ink">{children}</dd>
    </div>
  );
}

export function RunLink({ run }: { run: Run }) {
  const v = runStatusView(run.status);
  const Icon = v.icon;
  return (
    <Link to={`/work/runs/${encodeURIComponent(run.id)}`} className="flex min-h-12 items-center gap-3 py-2 hover:bg-surface-2">
      <Icon className={`size-4 shrink-0 ${TONE_TEXT[v.tone]}`} aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-ink">{v.label}</span>
        <span className="block text-xs text-ink-3">
          <RelativeTime iso={run.startedAt} /> · {plural(run.steps, 'step')} · {formatDuration(runDuration(run))} · {formatUsd(run.costUsd)}
        </span>
      </span>
      <ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden />
    </Link>
  );
}

/** One task: everything known about it, its runs, and what the owner can do (edit, reprioritise, cancel, retry). */
export function TaskSheet({
  task,
  onClose,
  onChange,
  onDeleted,
}: {
  task: Task | null;
  onClose: () => void;
  onChange: (t: Task) => void;
  onDeleted: (id: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const agent = useLive((s) => s.agent);
  const { confirm, dialog } = useConfirm();
  const runs = useResource(task ? `task-runs:${task.id}:${task.updatedAt}` : null, (signal) =>
    api.runs.list({ taskId: task?.id, limit: 20 }, signal),
  );

  const patch = useAsyncAction(
    async (body: Parameters<typeof api.tasks.update>[1], success: string) => {
      if (!task) return;
      onChange(await api.tasks.update(task.id, body));
      toast.success(success);
    },
    { errorPrefix: 'The task was not changed' },
  );
  const stop = useAsyncAction(async () => live.setAgent(await api.agent.stopRun()), { errorPrefix: 'Could not stop the run' });
  const remove = useAsyncAction(
    async () => {
      if (!task) return;
      await api.tasks.remove(task.id);
      onDeleted(task.id);
      toast.success('Task deleted');
    },
    { errorPrefix: 'The task was not deleted' },
  );

  const close = () => {
    setEditing(false);
    onClose();
  };

  if (!task) return <Sheet open={false} onClose={close} title="Task">{null}</Sheet>;

  const status = taskStatusView(task.status);
  const isCurrent = agent?.currentTask?.id === task.id;
  const can = taskActions(task, isCurrent);
  const busy = patch.busy || remove.busy;

  return (
    <>
      <Sheet
        open
        onClose={close}
        title={editing ? 'Edit task' : 'Task'}
        footer={
          editing ? (
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <Button variant="primary" type="submit" form="task-edit" loading={patch.busy}>
                Save task
              </Button>
            </div>
          ) : undefined
        }
      >
        {editing ? (
          <TaskForm
            formId="task-edit"
            task={task}
            onSubmit={(values) => {
              const body = taskPatch(task, values);
              if (!Object.keys(body).length) {
                setEditing(false);
                return;
              }
              void patch.run(body, 'Task saved').then(() => setEditing(false));
            }}
          />
        ) : (
          <div className="flex flex-col gap-5">
            <header className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={status.tone} icon={status.icon}>
                  {isCurrent ? 'Working on it now' : status.label}
                </Badge>
                <span className="text-sm text-ink-3">
                  {TASK_KIND_LABEL[task.kind] ?? task.kind} · {priorityLabel(task.priority)} priority ({task.priority})
                </span>
              </div>
              <h2 className="break-words text-lg font-semibold leading-snug text-ink">{task.title}</h2>
            </header>

            {task.status === 'blocked' ? (
              <Banner tone="warn" icon={Hand} title="Waiting on you">
                {task.blockedReason || 'The agent needs something from you before it can continue.'}
                {task.helpRequestId ? (
                  <>
                    {' '}
                    <Link to="/" className="font-medium text-ink underline">
                      Answer on Home
                    </Link>
                  </>
                ) : null}
              </Banner>
            ) : null}

            {task.description ? (
              <section aria-label="Instructions">
                <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-3">Instructions</h3>
                <Markdown text={task.description} className="text-[0.9375rem] text-ink" />
              </section>
            ) : null}

            {task.result ? (
              <section aria-label="Result" className="rounded-control bg-surface-2 px-4 py-3">
                <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-3">Result</h3>
                <Markdown text={task.result} className="text-[0.9375rem] text-ink" />
              </section>
            ) : null}

            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Fact label="Added">
                {formatDateTime(task.createdAt)} by {task.createdBy === 'owner' ? 'you' : task.createdBy === 'agent' ? 'the agent' : 'Rainmaker'}
              </Fact>
              <Fact label="Attempts">{task.attempts}</Fact>
              {task.notBefore ? (
                <Fact label={isScheduled(task, Date.now()) ? 'Starts no earlier than' : 'Not before'}>{formatDateTime(task.notBefore)}</Fact>
              ) : null}
              {task.startedAt ? <Fact label="Started">{formatDateTime(task.startedAt)}</Fact> : null}
              {task.finishedAt ? <Fact label="Finished">{formatDateTime(task.finishedAt)}</Fact> : null}
            </dl>

            <div className="flex flex-wrap gap-2">
              {can.stopRun ? (
                <Button icon={CircleStop} loading={stop.busy} onClick={() => void stop.run()}>
                  Stop this run
                </Button>
              ) : null}
              {can.edit ? (
                <Button icon={Pencil} disabled={busy} onClick={() => setEditing(true)}>
                  Edit
                </Button>
              ) : null}
              {can.top && task.priority < 100 ? (
                <Button icon={ArrowUpToLine} disabled={busy} onClick={() => void patch.run({ priority: 100 }, 'Moved to the front of the line')}>
                  Do this next
                </Button>
              ) : null}
              {can.retry ? (
                <Button
                  variant="primary"
                  icon={RotateCcw}
                  disabled={busy}
                  onClick={() => void patch.run({ status: 'todo' }, 'Back in the queue')}
                >
                  {task.status === 'done' ? 'Run it again' : 'Try again'}
                </Button>
              ) : null}
              {can.cancel ? (
                <Button
                  icon={Ban}
                  disabled={busy}
                  onClick={async () => {
                    const ok = await confirm({
                      title: 'Cancel this task?',
                      body: 'The agent will skip it. You can put it back in the queue later with "Try again".',
                      confirmLabel: 'Cancel task',
                      cancelLabel: 'Keep it',
                    });
                    if (ok) void patch.run({ status: 'cancelled' }, 'Task cancelled');
                  }}
                >
                  Cancel task
                </Button>
              ) : null}
            </div>

            <section aria-labelledby="task-runs-title" className="flex flex-col gap-1">
              <h3 id="task-runs-title" className="text-sm font-semibold text-ink">
                Runs
              </h3>
              {runs.data ? (
                runs.data.length ? (
                  <ul className="divide-y divide-line border-y border-line">
                    {runs.data.map((r) => (
                      <li key={r.id}>
                        <RunLink run={r} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-ink-3">Not started yet.</p>
                )
              ) : runs.error ? (
                <p className="text-sm text-bad">Runs could not load.</p>
              ) : (
                <Skeleton className="h-12 w-full" />
              )}
            </section>

            {task.status !== 'in_progress' ? (
              <div className="border-t border-line pt-4">
                <Button
                  variant="danger"
                  icon={Trash2}
                  loading={remove.busy}
                  onClick={async () => {
                    const ok = await confirm({
                      title: 'Delete this task?',
                      body: 'It is removed from the backlog for good. Runs it already made stay in the history.',
                      confirmLabel: 'Delete task',
                    });
                    if (ok) void remove.run();
                  }}
                >
                  Delete task
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </Sheet>
      {dialog}
    </>
  );
}
