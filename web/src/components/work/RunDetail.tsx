import { ArrowLeft, CircleCheck, CircleX, ExternalLink, ListTodo, MonitorPlay, Radio, ScrollText, CircleStop } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { RunDetail as RunDetailData } from '../../../../shared/api';
import type { Run, RunStep } from '../../../../shared/types';
import { api } from '../../lib/api';
import { formatDateTime, formatTime, formatUsd, plural } from '../../lib/format';
import { useAsyncAction, useNow, useResource } from '../../lib/hooks';
import { live, useLive, useLiveEvent } from '../../lib/live';
import { ErrorCard } from '../results/ErrorCard';
import { shortUrl } from '../results/resultsLogic';
import { Badge } from '../ui/Badge';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { EmptyState } from '../ui/EmptyState';
import { Markdown } from '../ui/Markdown';
import { LoadingRegion, Skeleton } from '../ui/Skeleton';
import {
  formatDuration,
  formatTokens,
  mergeSteps,
  RUN_KIND_LABEL,
  runDuration,
  runStatusView,
  stepFromEvent,
  summarizeArgs,
  toolLabel,
} from './workLogic';

const WINDOW = 40;

function StepItem({ step, latest }: { step: RunStep; latest: boolean }) {
  return (
    <li className="relative flex gap-3 pb-5 last:pb-1">
      <span aria-hidden className="absolute bottom-0 left-[0.9375rem] top-9 w-px bg-line" />
      <span
        className={`relative z-[1] grid size-8 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums ${
          latest ? 'bg-accent text-accent-ink' : 'bg-surface-2 text-ink-2'
        }`}
      >
        {step.index}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-1">
        <div className="flex items-baseline justify-between gap-3">
          <p className="min-w-0 break-words text-[0.9375rem] leading-snug text-ink">
            <span className="sr-only">Step {step.index}: </span>
            {step.note || 'No note for this step.'}
          </p>
          <time dateTime={step.createdAt} title={formatDateTime(step.createdAt)} className="shrink-0 text-xs text-ink-3 tabular-nums">
            {formatTime(step.createdAt)}
          </time>
        </div>
        {step.actions.length ? (
          <ul className="flex flex-col gap-1.5">
            {step.actions.map((a, i) => {
              const args = summarizeArgs(a.args);
              return (
                <li key={i} className="rounded-control border border-line bg-surface-2/60 px-3 py-2 text-sm">
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    {a.ok ? (
                      <CircleCheck className="size-4 shrink-0 text-good" aria-label="Succeeded" />
                    ) : (
                      <CircleX className="size-4 shrink-0 text-bad" aria-label="Failed" />
                    )}
                    <code className="font-mono text-[0.8125rem] font-semibold text-ink">{toolLabel(a.tool)}</code>
                    {!a.ok ? <span className="text-xs font-semibold text-bad">failed</span> : null}
                  </p>
                  {args.length ? (
                    <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-[0.8125rem]">
                      {args.map(([k, v]) => (
                        <div key={k} className="contents">
                          <dt className="text-ink-3">{k}</dt>
                          <dd className="min-w-0 break-words text-ink-2">{v}</dd>
                        </div>
                      ))}
                    </dl>
                  ) : null}
                  {a.result ? (
                    <p className={`mt-1 break-words text-[0.8125rem] ${a.ok ? 'text-ink-2' : 'text-bad'}`}>
                      <span className="text-ink-3">→ </span>
                      {a.result}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
        {step.url ? (
          <a
            href={step.url}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="inline-flex min-w-0 max-w-full items-center gap-1 self-start text-xs text-ink-3 hover:text-ink hover:underline"
            title={step.url}
          >
            <span className="truncate">{shortUrl(step.url)}</span>
            <ExternalLink className="size-3 shrink-0" aria-hidden />
          </a>
        ) : null}
      </div>
    </li>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink-3">{label}</dt>
      <dd className="truncate font-semibold text-ink" title={value}>
        {value}
      </dd>
    </div>
  );
}

/** Work → a run: outcome, cost and the step-by-step log, following along live while it runs. */
export function RunDetail({ runId }: { runId: string }) {
  const detail = useResource<RunDetailData>(`run:${runId}`, (signal) => api.runs.get(runId, signal));
  const [liveSteps, setLiveSteps] = useState<RunStep[]>([]);
  const [shown, setShown] = useState(WINDOW);
  const [follow, setFollow] = useState(true);
  const currentRun = useLive((s) => (s.agent?.currentRun?.id === runId ? s.agent.currentRun : null));
  const now = useNow(5_000);
  const endRef = useRef<HTMLDivElement>(null);
  const stop = useAsyncAction(async () => live.setAgent(await api.agent.stopRun()), { errorPrefix: 'Could not stop the run' });
  const refetch = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (refetch.current) clearTimeout(refetch.current);
  }, []);

  useLiveEvent(['step', 'run.finished'], (ev) => {
    if (ev.type === 'step') {
      const step = stepFromEvent(ev);
      if (step && step.runId === runId) setLiveSteps((prev) => mergeSteps(prev, [step]));
      return;
    }
    const run = ev.data.run as Run | undefined;
    if (run?.id === runId) {
      if (refetch.current) clearTimeout(refetch.current);
      refetch.current = setTimeout(() => void detail.reload(), 400);
    }
  });

  const data = detail.data;
  const run: Run | null = data ? (currentRun ? { ...data.run, ...currentRun } : data.run) : null;
  const steps = data ? mergeSteps(data.steps, liveSteps) : [];
  const running = run?.status === 'running';
  const lastIndex = steps[steps.length - 1]?.index;

  // While following a running log, keep the newest step in view.
  useEffect(() => {
    if (!running || !follow || lastIndex === undefined) return;
    endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [lastIndex, running, follow]);

  if (detail.error && !data) {
    return (
      <div className="flex flex-col gap-4">
        <BackLink />
        <ErrorCard what="This run" error={detail.error} onRetry={() => void detail.reload()} />
      </div>
    );
  }
  if (!data || !run) {
    return (
      <LoadingRegion label="Loading the run">
        <div className="flex flex-col gap-4">
          <BackLink />
          <Skeleton className="h-44 w-full rounded-card" />
          <Skeleton className="h-96 w-full rounded-card" />
        </div>
      </LoadingRegion>
    );
  }

  const v = runStatusView(run.status);
  const hidden = Math.max(0, steps.length - shown);
  const visible = steps.slice(hidden);

  return (
    <div className="flex flex-col gap-5">
      <BackLink />
      <Card className="flex flex-col gap-4 p-4 sm:p-5">
        <header className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={v.tone} icon={v.icon}>
              {v.label}
            </Badge>
            <span className="text-sm text-ink-3">{RUN_KIND_LABEL[run.kind] ?? run.kind}</span>
          </div>
          <h1 className="break-words text-xl font-semibold leading-snug tracking-tight text-ink">{run.title}</h1>
          {data.task ? (
            <Link
              to={`/work?task=${encodeURIComponent(data.task.id)}`}
              className="inline-flex min-h-9 items-center gap-1.5 self-start text-sm font-medium text-accent hover:underline"
            >
              <ListTodo className="size-4" aria-hidden />
              Task: {data.task.title}
            </Link>
          ) : null}
        </header>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
          <Fact label="Started" value={formatDateTime(run.startedAt)} />
          <Fact label={running ? 'Running for' : 'Took'} value={formatDuration(runDuration(run, now))} />
          <Fact label="Steps" value={String(Math.max(run.steps, steps.length))} />
          <Fact label="AI spend" value={formatUsd(run.costUsd)} />
          <Fact label="Tokens in / out" value={`${formatTokens(run.inputTokens)} / ${formatTokens(run.outputTokens)}`} />
          <Fact label="Model" value={run.model ? `${run.model}` : '—'} />
        </dl>
        {running ? (
          <div className="flex flex-wrap gap-2">
            <Link
              to="/live"
              className="inline-flex min-h-11 items-center gap-2 rounded-control bg-accent px-4 font-medium text-accent-ink hover:bg-accent-strong"
            >
              <MonitorPlay className="size-4" aria-hidden />
              Watch live
            </Link>
            <Button icon={CircleStop} loading={stop.busy} onClick={() => void stop.run()}>
              Stop this run
            </Button>
          </div>
        ) : null}
      </Card>

      {run.error ? (
        <Banner tone="bad" title="What went wrong">
          <span className="break-words">{run.error}</span>
        </Banner>
      ) : null}
      {run.summary ? (
        <Card className="p-4 sm:p-5">
          <h2 className="mb-2 text-sm font-semibold text-ink">Summary</h2>
          <Markdown text={run.summary} className="text-[0.9375rem] text-ink" />
        </Card>
      ) : null}

      <section aria-labelledby="steps-title" className="flex flex-col gap-2">
        <div className="flex min-h-11 flex-wrap items-center justify-between gap-2">
          <h2 id="steps-title" className="flex items-center gap-2 text-[0.9375rem] font-semibold text-ink">
            <ScrollText className="size-4 text-ink-3" aria-hidden />
            Step by step
            <span className="font-normal text-ink-3">· {plural(steps.length, 'step')}</span>
          </h2>
          {running ? (
            <button
              type="button"
              aria-pressed={follow}
              onClick={() => setFollow((f) => !f)}
              className="inline-flex min-h-11 items-center gap-2 rounded-full px-3 text-sm font-medium text-accent hover:bg-accent-soft"
            >
              <Radio className="size-4" aria-hidden />
              {follow ? 'Following live' : 'Follow live'}
            </button>
          ) : null}
        </div>
        <Card className="p-4 sm:p-5">
          {steps.length ? (
            <>
              {hidden ? (
                <Button variant="ghost" className="mb-3 w-full" onClick={() => setShown((n) => n + WINDOW)}>
                  Show {Math.min(WINDOW, hidden)} earlier {hidden === 1 ? 'step' : 'steps'} ({hidden} hidden)
                </Button>
              ) : null}
              <ol aria-label="Steps" aria-live={running ? 'polite' : undefined} aria-relevant="additions" className="flex flex-col">
                {visible.map((s) => (
                  <StepItem key={s.index} step={s} latest={running && s.index === lastIndex} />
                ))}
              </ol>
              <div ref={endRef} />
            </>
          ) : (
            <EmptyState icon={ScrollText} title={running ? 'Starting…' : 'No steps recorded'}>
              {running ? 'The first step appears here as soon as the agent takes it.' : 'This run ended before taking a step.'}
            </EmptyState>
          )}
        </Card>
      </section>
    </div>
  );
}

function BackLink() {
  return (
    <Link to="/work/runs" className="inline-flex min-h-11 items-center gap-1.5 self-start rounded-control pr-2 text-sm font-medium text-ink-2 hover:text-ink">
      <ArrowLeft className="size-4" aria-hidden />
      All runs
    </Link>
  );
}
