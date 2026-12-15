import { CalendarClock, GraduationCap, Settings2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { Campaign } from '../../../../shared/types';
import { api } from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { useNow, useResource } from '../../lib/hooks';
import { Card } from '../ui/Card';

function every(hours: number): string {
  if (hours % 24 === 0) return hours === 24 ? 'every day' : `every ${hours / 24} days`;
  return hours === 1 ? 'every hour' : `every ${hours} hours`;
}

/** When it last reviewed its strategy and last ran a learning sprint, and how often it does each. */
export function RhythmCard({ campaign }: { campaign: Campaign | null }) {
  const now = useNow(60_000);
  // Same cache key as Settings, so both screens share one copy.
  const settings = useResource('settings', (signal) => api.settings.get(signal));
  const s = settings.data;
  const rows: { icon: typeof CalendarClock; label: string; value: ReactNode }[] = [
    {
      icon: CalendarClock,
      label: 'Strategy review',
      value: (
        <>
          {campaign?.lastReviewAt ? `Reviewed ${formatRelative(campaign.lastReviewAt, now)}` : 'Not yet'}
          {s ? <span className="text-ink-3"> · {every(s.review.everyHours)}</span> : null}
        </>
      ),
    },
    {
      icon: GraduationCap,
      label: 'Learning sprint',
      value: (
        <>
          {campaign?.lastLearnAt ? `Studied ${formatRelative(campaign.lastLearnAt, now)}` : 'Not yet'}
          {s ? <span className="text-ink-3"> · {s.learning.enabled ? every(s.learning.everyHours) : 'switched off'}</span> : null}
        </>
      ),
    },
  ];
  return (
    <Card className="flex flex-col gap-3 p-4 sm:p-5" aria-labelledby="rhythm-title">
      <h2 id="rhythm-title" className="text-[1.0625rem] font-semibold tracking-tight">
        How it improves
      </h2>
      <dl className="flex flex-col gap-3">
        {rows.map((r) => {
          const Icon = r.icon;
          return (
            <div key={r.label} className="flex items-start gap-3">
              <Icon className="mt-0.5 size-5 shrink-0 text-ink-3" aria-hidden />
              <div className="min-w-0">
                <dt className="text-sm font-medium text-ink">{r.label}</dt>
                <dd className="text-sm text-ink-2">{r.value}</dd>
              </div>
            </div>
          );
        })}
      </dl>
      <p className="text-sm text-ink-3">
        At each review it reads its results, saves lessons and rewrites its strategy. In a learning sprint it studies selling on its own.
      </p>
      <Link
        to="/settings/autonomy#learning"
        className="inline-flex min-h-9 w-fit items-center gap-1.5 text-sm font-medium text-accent hover:underline pointer-coarse:min-h-11"
      >
        <Settings2 className="size-4" aria-hidden />
        Change how often
      </Link>
    </Card>
  );
}
