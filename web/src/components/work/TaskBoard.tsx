import { AlarmClock, ChevronRight, ListTodo, MonitorPlay, Plus, ScrollText, CircleStop } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { Campaign, Task } from '../../../../shared/types';
import { phaseView } from '../../lib/agentView';
import { api } from '../../lib/api';
import { cx } from '../../lib/cx';
import { formatRelative, formatUsd, plural } from '../../lib/format';
import { useAsyncAction, useNow } from '../../lib/hooks';
import { live, useLive } from '../../lib/live';
import { toast } from '../../lib/toast';
import { PhaseDot } from '../agent/PhaseDot';
import { ErrorCard } from '../results/ErrorCard';
import { TONE_SOFT } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card, SectionTitle } from '../ui/Card';
import { EmptyState } from '../ui/EmptyState';
import { Sheet } from '../ui/Sheet';
import { LoadingRegion, Skeleton } from '../ui/Skeleton';
import { TaskForm, type TaskFormValues } from './TaskForm';
import { TaskSheet } from './TaskSheet';
import { useTasks } from './useWorkData';
import { groupTasks, isScheduled, priorityLabel, runDuration, formatDuration, TASK_KIND_LABEL, taskStatusView, upsertTask } from './workLogic';

const DONE_PAGE = 10;

function TaskRow({ task, now, current, onOpen }: { task: Task; now: number; current: boolean; onOpen: () => void }) {
  const v = taskStatusView(task.status);
  const Icon = v.icon;
  const scheduled = isScheduled(task, now);
  let meta: string | null = null;
  if (task.status === 'blocked') meta = task.blockedReason;
  else if (scheduled) meta = `Starts ${formatRelative(task.notBefore, now)}`;
  else if ((task.status === 'done' || task.status === 'failed') && task.result) meta = task.result.replace(/[#*_`>]/g, '').replace(/\s+/g, ' ');
  return (
    <li>
      <button type="button" onClick={onOpen} className="flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-2 sm:px-5">
        <span className={cx('mt-0.5 grid size-8 shrink-0 place-items-center rounded-full', TONE_SOFT[v.tone])}>
          <Icon className="size-4" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 break-words font-medium leading-snug text-ink">{task.title}</span>
          <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-3">
            <span className="sr-only">{current ? 'Working on it now' : v.label}. </span>
            <span>{TASK_KIND_LABEL[task.kind] ?? task.kind}</span>
            {task.status === 'todo' || task.status === 'blocked' ? (
              <>
                <span aria-hidden>·</span>
                <span className={task.priority >= 90 ? 'font-semibold text-ink-2' : undefined}>{priorityLabel(task.priority)}</span>
              </>
            ) : null}
            {task.createdBy === 'owner' ? (
              <>
                <span aria-hidden>·</span>
                <span>added by you</span>
              </>
            ) : null}
            {task.status === 'failed' ? (
              <>
                <span aria-hidden>·</span>
                <span className="font-semibold text-bad">Failed</span>
              </>
            ) : task.status === 'cancelled' ? (
              <>
                <span aria-hidden>·</span>
                <span>Cancelled</span>
              </>
            ) : null}
            {task.finishedAt && (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled') ? (
              <>
                <span aria-hidden>·</span>
                <span>{formatRelative(task.finishedAt, now)}</span>
              </>
            ) : null}
          </span>
          {meta ? (
            <span className={cx('mt-1 line-clamp-2 break-words text-sm', task.status === 'blocked' ? 'text-warn' : 'text-ink-3')}>{meta}</span>
          ) : null}
        </span>
        <ChevronRight className="mt-1.5 size-4 shrink-0 text-ink-3" aria-hidden />
      </button>
    </li>
  );
}

/** The hero of Work: what the agent is doing right now (live), with the run log, live view and stop. */
function NowCard({ tasks, onOpen }: { tasks: readonly Task[]; onOpen: (id: string) => void }) {
  const agent = useLive((s) => s.agent);
  const now = useNow(15_000);
  const stop = useAsyncAction(async () => live.setAgent(await api.agent.stopRun()), { errorPrefix: 'Could not stop the run' });
  const wake = useAsyncAction(async () => live.setAgent(await api.agent.wake()), { errorPrefix: 'Could not wake the agent' });
  if (!agent) return <Skeleton className="h-40 w-full rounded-card" />;
  const view = phaseView(agent.phase);
  const run = agent.currentRun;
  const task = agent.currentTask ? (tasks.find((t) => t.id === agent.currentTask?.id) ?? agent.currentTask) : null;
  const working = agent.phase === 'working' && !!run;
  return (
    <section
      aria-labelledby="now-title"
      className={cx('flex flex-col gap-3 rounded-card border border-line p-4 shadow-card sm:p-5', working ? 'bg-accent-soft' : 'bg-surface')}
    >
      <div aria-live="polite" aria-atomic="true" className="flex flex-col gap-1.5">
        <h2 id="now-title" className="flex items-center gap-2 text-sm font-semibold text-ink-2">
          <PhaseDot phase={agent.phase} />
          Now · {view.label}
        </h2>
        {working ? (
          <>
            <p className="break-words text-lg font-semibold leading-snug text-ink">{task?.title ?? run.title}</p>
            <p className="break-words text-[0.9375rem] text-ink-2">
              <span className="sr-only">Current step: </span>
              {agent.detail}
            </p>
            <p className="text-sm text-ink-3">
              Step {run.steps + 1} · {formatDuration(runDuration(run, now))} so far · {formatUsd(run.costUsd)}
            </p>
          </>
        ) : (
          <p className="break-words text-[0.9375rem] text-ink-2">{agent.detail || 'Not working on anything right now.'}</p>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        {working ? (
          <>
            <Link
              to={`/work/runs/${encodeURIComponent(run.id)}`}
              className="inline-flex min-h-11 items-center gap-2 rounded-control bg-accent px-4 font-medium text-accent-ink hover:bg-accent-strong"
            >
              <ScrollText className="size-4" aria-hidden />
              Follow the steps
            </Link>
            <Link
              to="/live"
              className="inline-flex min-h-11 items-center gap-2 rounded-control border border-line-strong bg-surface px-4 font-medium text-ink hover:bg-surface-2"
            >
              <MonitorPlay className="size-4" aria-hidden />
              Watch live
            </Link>
            {task ? (
              <Button variant="ghost" onClick={() => onOpen(task.id)}>
                Task details
              </Button>
            ) : null}
            <Button icon={CircleStop} loading={stop.busy} onClick={() => void stop.run()}>
              Stop this run
            </Button>
          </>
        ) : agent.phase === 'idle' && agent.enabled ? (
          <Button icon={AlarmClock} onClick={() => void wake.run()} loading={wake.busy}>
            Start the next task now
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function Group({ id, title, subtitle, tasks, now, currentId, onOpen, footer }: {
  id: string;
  title: string;
  subtitle?: string;
  tasks: readonly Task[];
  now: number;
  currentId: string | null;
  onOpen: (id: string) => void;
  footer?: ReactNode;
}) {
  if (!tasks.length) return null;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <SectionTitle id={id} title={title} count={tasks.length} subtitle={subtitle} />
      <Card className="overflow-hidden">
        <ul className="divide-y divide-line">
          {tasks.map((t) => (
            <TaskRow key={t.id} task={t} now={now} current={t.id === currentId} onOpen={() => onOpen(t.id)} />
          ))}
        </ul>
        {footer}
      </Card>
    </section>
  );
}

/** Work → Tasks: Now, Next, Waiting on you, Done; add, edit, reprioritise, cancel and retry tasks. */
export function TaskBoard({ campaign }: { campaign: Campaign }) {
  const tasks = useTasks(campaign.id);
  const agent = useLive((s) => s.agent);
  const now = useNow(60_000);
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const [doneLimit, setDoneLimit] = useState(DONE_PAGE);
  const currentId = agent?.currentTask?.id ?? null;
  const groups = useMemo(() => groupTasks(tasks.data ?? [], currentId, now), [tasks.data, currentId, now]);
  const openId = params.get('task');
  const open = tasks.data?.find((t) => t.id === openId) ?? null;

  const openTask = (id: string) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        next.set('task', id);
        return next;
      },
      { replace: !!openId, state: { taskOpened: true } },
    );
  const closeTask = () => {
    if ((location.state as { taskOpened?: boolean } | null)?.taskOpened) navigate(-1);
    else
      setParams(
        (p) => {
          const next = new URLSearchParams(p);
          next.delete('task');
          return next;
        },
        { replace: true },
      );
  };

  const create = useAsyncAction(
    async (v: TaskFormValues) => {
      const task = await api.tasks.create({
        campaignId: campaign.id,
        title: v.title,
        description: v.description || undefined,
        kind: v.kind,
        priority: v.priority,
        notBefore: v.notBefore,
      });
      tasks.mutate((prev) => upsertTask(prev ?? [], task));
      toast.success('Task added. The agent picks it up by priority.');
      setAdding(false);
    },
    { errorPrefix: 'The task was not added' },
  );

  const nextCount = groups.next.length;
  // The Now card above already shows the task the agent is working on; the group lists any others.
  const shownInCard = agent?.phase === 'working' && agent.currentRun ? currentId : null;
  const otherNow = groups.now.filter((t) => t.id !== shownInCard);
  return (
    <div className="flex flex-col gap-6">
      <NowCard tasks={tasks.data ?? []} onOpen={openTask} />

      <div className={cx('flex flex-wrap items-center justify-between gap-3', tasks.data && !tasks.data.length && 'hidden')}>
        <p className="text-sm text-ink-3">
          {tasks.data ? `${plural(nextCount, 'task')} in the queue${groups.waiting.length ? ` · ${groups.waiting.length} waiting on you` : ''}` : ' '}
        </p>
        <Button variant="primary" icon={Plus} onClick={() => setAdding(true)} className="w-full sm:w-auto">
          Add a task
        </Button>
      </div>

      {tasks.data ? (
        tasks.data.length ? (
          <>
            <Group id="g-now" title={shownInCard ? 'Also in progress' : 'Now'} tasks={otherNow} now={now} currentId={currentId} onOpen={openTask} />
            <Group
              id="g-waiting"
              title="Waiting on you"
              subtitle="Blocked until you answer or act"
              tasks={groups.waiting}
              now={now}
              currentId={currentId}
              onOpen={openTask}
            />
            <Group id="g-next" title="Next" subtitle="In the order the agent will pick them" tasks={groups.next} now={now} currentId={currentId} onOpen={openTask} />
            <Group
              id="g-done"
              title="Done"
              tasks={groups.done.slice(0, doneLimit)}
              now={now}
              currentId={currentId}
              onOpen={openTask}
              footer={
                groups.done.length > doneLimit ? (
                  <button
                    type="button"
                    onClick={() => setDoneLimit((n) => n + 25)}
                    className="min-h-12 w-full border-t border-line text-sm font-medium text-accent hover:bg-surface-2"
                  >
                    Show {Math.min(25, groups.done.length - doneLimit)} more of {groups.done.length}
                  </button>
                ) : null
              }
            />
            {!groups.next.length && !groups.now.length && !groups.waiting.length ? (
              <p className="text-sm text-ink-3">The queue is empty. The agent plans new tasks at its next review, or you can add one.</p>
            ) : null}
          </>
        ) : (
          <Card>
            <EmptyState
              icon={ListTodo}
              title="No tasks yet"
              action={
                <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>
                  Add the first task
                </Button>
              }
            >
              The agent writes its own plan once it has read your product. You can also give it work directly.
            </EmptyState>
          </Card>
        )
      ) : tasks.error ? (
        <ErrorCard what="Tasks" error={tasks.error} onRetry={() => void tasks.reload()} />
      ) : (
        <LoadingRegion label="Loading tasks">
          <div className="flex flex-col gap-3">
            <Skeleton className="h-5 w-24" />
            <Skeleton className="h-48 w-full rounded-card" />
          </div>
        </LoadingRegion>
      )}

      <Sheet
        open={adding}
        onClose={() => setAdding(false)}
        title="Add a task"
        footer={
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="ghost" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form="task-add" loading={create.busy}>
              Add task
            </Button>
          </div>
        }
      >
        {adding ? <TaskForm formId="task-add" onSubmit={(v) => void create.run(v)} /> : null}
      </Sheet>

      <TaskSheet
        task={open}
        onClose={closeTask}
        onChange={(t) => tasks.mutate((prev) => upsertTask(prev ?? [], t))}
        onDeleted={(id) => {
          tasks.mutate((prev) => (prev ?? []).filter((t) => t.id !== id));
          closeTask();
        }}
      />
    </div>
  );
}
