import { Activity, ExternalLink } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { AgentEvent } from '../../../../shared/types';
import { api } from '../../lib/api';
import { eventView } from '../../lib/agentView';
import { cx } from '../../lib/cx';
import { formatDayLabel, hostOf } from '../../lib/format';
import { useAsyncAction } from '../../lib/hooks';
import { live, useLive } from '../../lib/live';
import type { Tone } from '../../lib/tone';
import { TONE_SOFT } from '../ui/Badge';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { RelativeTime } from '../ui/RelativeTime';
import { Skeleton } from '../ui/Skeleton';

function EventRow({ ev }: { ev: AgentEvent }) {
  const v = eventView(ev);
  const Icon = v.icon;
  return (
    <li className="flex gap-3 py-2.5">
      <span className={cx('mt-0.5 grid size-8 shrink-0 place-items-center rounded-full', TONE_SOFT[v.tone as Tone])}>
        <Icon className="size-4" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-3">
          <p className="min-w-0 break-words text-[0.9375rem] leading-snug text-ink">{v.title}</p>
          <RelativeTime iso={ev.ts} className="shrink-0 text-xs text-ink-3" />
        </div>
        {v.detail || v.url ? (
          <p className="mt-0.5 line-clamp-2 break-words text-sm text-ink-3">
            {v.detail}
            {v.detail && v.url ? ' · ' : null}
            {v.url ? (
              <a
                href={v.url}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="inline-flex items-center gap-0.5 text-ink-2 underline-offset-2 hover:underline"
              >
                {hostOf(v.url)}
                <ExternalLink className="size-3" aria-hidden />
              </a>
            ) : null}
          </p>
        ) : null}
      </div>
    </li>
  );
}

/**
 * The agent's activity: persisted events from the live store (SSE), newest first, grouped by day, with
 * "Show more" reaching back through /api/events. Optional `filter` narrows it (e.g. one run's events).
 */
export function ActivityFeed({
  initial = 12,
  filter,
  emptyText = 'When the agent works, every step it takes shows up here.',
}: {
  initial?: number;
  filter?: (ev: AgentEvent) => boolean;
  emptyText?: string;
}) {
  const events = useLive((s) => s.events);
  const stream = useLive((s) => s.stream);
  const [limit, setLimit] = useState(initial);
  const [exhausted, setExhausted] = useState(false);
  const visible = useMemo(() => (filter ? events.filter(filter) : events), [events, filter]);
  const shown = visible.slice(0, limit);
  const older = useAsyncAction(async () => {
    const oldest = events[events.length - 1]?.id;
    const page = await api.events.list({ beforeId: oldest, limit: 50 });
    if (page.length < 50) setExhausted(true);
    live.addHistory(page);
  }, { errorPrefix: 'Could not load older activity' });

  const groups = useMemo(() => {
    const now = new Date();
    const out: { label: string; items: AgentEvent[] }[] = [];
    for (const ev of shown) {
      const label = formatDayLabel(ev.ts, now);
      const last = out[out.length - 1];
      if (last?.label === label) last.items.push(ev);
      else out.push({ label, items: [ev] });
    }
    return out;
  }, [shown]);

  if (!events.length && (stream === 'connecting' || stream === 'idle')) {
    return (
      <div className="flex flex-col gap-4 py-2" aria-hidden>
        {[0, 1, 2].map((i) => (
          <div key={i} className="flex gap-3">
            <Skeleton className="size-8 rounded-full" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-3.5 w-4/5" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (!visible.length) return <EmptyState icon={Activity} title="No activity yet">{emptyText}</EmptyState>;

  const canShowMore = visible.length > limit || !exhausted;
  return (
    <div className="flex flex-col">
      {groups.map((g) => (
        <section key={g.label} aria-label={g.label}>
          <h3 className="sticky top-14 z-10 -mx-1 bg-surface px-1 pb-1 pt-3 text-xs font-semibold uppercase tracking-wide text-ink-3 lg:top-0">
            {g.label}
          </h3>
          <ul className="divide-y divide-line">
            {g.items.map((ev) => (
              <EventRow key={ev.id} ev={ev} />
            ))}
          </ul>
        </section>
      ))}
      {canShowMore ? (
        <Button
          variant="ghost"
          className="mt-2 self-center"
          loading={older.busy}
          onClick={() => {
            if (visible.length > limit) setLimit((l) => l + 25);
            else void older.run().then(() => setLimit((l) => l + 25));
          }}
        >
          Show more
        </Button>
      ) : null}
    </div>
  );
}
