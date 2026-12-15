import { ChevronRight, History } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Campaign, Run } from '../../../../shared/types';
import { cx } from '../../lib/cx';
import { formatUsd, plural } from '../../lib/format';
import { useNow } from '../../lib/hooks';
import { useLive } from '../../lib/live';
import { ErrorCard } from '../results/ErrorCard';
import { TONE_SOFT } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { EmptyState } from '../ui/EmptyState';
import { LoadingRegion, Skeleton } from '../ui/Skeleton';
import { RelativeTime } from '../ui/RelativeTime';
import { useRuns } from './useWorkData';
import { formatDuration, RUN_KIND_LABEL, runDuration, runStatusView } from './workLogic';

const PAGE = 50;
const MAX = 500;

function RunRow({ run, now }: { run: Run; now: number }) {
  const v = runStatusView(run.status);
  const Icon = v.icon;
  const running = run.status === 'running';
  return (
    <li>
      <Link to={`/work/runs/${encodeURIComponent(run.id)}`} className="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-surface-2 sm:px-5">
        <span className={cx('mt-0.5 grid size-8 shrink-0 place-items-center rounded-full', TONE_SOFT[v.tone])}>
          <Icon className={cx('size-4', running && 'motion-safe:animate-spin')} aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-3">
            <span className="line-clamp-2 min-w-0 break-words font-medium leading-snug text-ink">{run.title}</span>
            <RelativeTime iso={run.startedAt} className="shrink-0 text-xs text-ink-3" />
          </span>
          <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-3">
            <span className={cx('font-semibold', v.tone === 'bad' ? 'text-bad' : v.tone === 'good' ? 'text-good' : v.tone === 'accent' ? 'text-accent' : v.tone === 'warn' ? 'text-warn' : 'text-ink-2')}>
              {v.label}
            </span>
            <span aria-hidden>·</span>
            <span>{RUN_KIND_LABEL[run.kind] ?? run.kind}</span>
            <span aria-hidden>·</span>
            <span>{plural(run.steps, 'step')}</span>
            <span aria-hidden>·</span>
            <span>{formatDuration(runDuration(run, now))}</span>
            <span aria-hidden>·</span>
            <span>{formatUsd(run.costUsd)}</span>
          </span>
          {run.error || run.summary ? (
            <span className={cx('mt-1 line-clamp-2 break-words text-sm', run.error ? 'text-bad' : 'text-ink-3')}>
              {(run.error ?? run.summary ?? '').replace(/[#*_`>]/g, '').replace(/\s+/g, ' ')}
            </span>
          ) : null}
        </span>
        <ChevronRight className="mt-1.5 size-4 shrink-0 text-ink-3" aria-hidden />
      </Link>
    </li>
  );
}

/** Work → Runs: every working session with its outcome, duration, steps and cost; opens the step log. */
export function RunList({ campaign }: { campaign: Campaign }) {
  const [limit, setLimit] = useState(PAGE);
  const runs = useRuns(campaign.id, limit);
  const current = useLive((s) => s.agent?.currentRun ?? null);
  const now = useNow(30_000);
  // Loading a longer page keeps the current list on screen instead of flashing a skeleton.
  const last = useRef<Run[] | undefined>(undefined);
  if (runs.data) last.current = runs.data;
  const data = runs.data ?? last.current;

  if (runs.error && !data) return <ErrorCard what="Runs" error={runs.error} onRetry={() => void runs.reload()} />;
  if (!data) {
    return (
      <LoadingRegion label="Loading runs">
        <Skeleton className="h-96 w-full rounded-card" />
      </LoadingRegion>
    );
  }
  // The live status carries the running run's latest step count and cost.
  const list = data.map((r) => (current && r.id === current.id ? { ...r, ...current } : r));
  const spent = list.reduce((a, r) => a + r.costUsd, 0);
  return (
    <div className="flex flex-col gap-3">
      {list.length ? (
        <>
          <p className="text-sm text-ink-3">
            {plural(list.length, 'run')}, newest first · {formatUsd(spent)} AI spend
          </p>
          <Card className="overflow-hidden">
            <ul className="divide-y divide-line" aria-label="Runs">
              {list.map((r) => (
                <RunRow key={r.id} run={r} now={now} />
              ))}
            </ul>
          </Card>
          {data.length >= limit && limit < MAX ? (
            <Button variant="ghost" className="self-center" loading={runs.loading || runs.refreshing} onClick={() => setLimit((n) => Math.min(MAX, n + PAGE))}>
              Show older runs
            </Button>
          ) : null}
        </>
      ) : (
        <Card>
          <EmptyState icon={History} title="No runs yet">
            Each time the agent works on something (a task, a review, a chat reply) it records a run with every step it took.
          </EmptyState>
        </Card>
      )}
    </div>
  );
}
