import { useEffect, useRef } from 'react';
import type { MetricsSummary } from '../../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { useAppState } from '../../lib/appState';
import { computeDelta, formatCount, formatDay } from '../../lib/format';
import { useResource } from '../../lib/hooks';
import { useLiveEvent } from '../../lib/live';
import { Button } from '../ui/Button';
import { SectionTitle } from '../ui/Card';
import { Skeleton } from '../ui/Skeleton';
import { StatTile } from '../viz/StatTile';

type MetricKey = 'views' | 'clicks' | 'leads' | 'conversions';

const TILES: readonly { key: MetricKey; label: string }[] = [
  { key: 'views', label: 'Visits' },
  { key: 'clicks', label: 'Link clicks' },
  { key: 'leads', label: 'Leads' },
  { key: 'conversions', label: 'Sales' },
];

const DAYS = 7;

/** Visits, link clicks, leads and sales for the last 7 days, each with a daily sparkline and a delta. */
export function KpiRow() {
  const { campaign, state } = useAppState();
  const campaignId = campaign?.id;
  const metrics = useResource<MetricsSummary>(
    `metrics:${campaignId ?? 'all'}:${DAYS}`,
    (signal) => api.metrics({ campaignId, days: DAYS }, signal),
    { refreshMs: 5 * 60_000 },
  );
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { reload } = metrics;
  useLiveEvent(['lead.created', 'conversion', 'page.saved'], () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void reload(), 1500);
  });
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const subtitle = state.campaigns.length > 1 && campaign ? `Last 7 days · ${campaign.name}` : 'Last 7 days';

  return (
    <section aria-labelledby="kpi-title" className="flex flex-col gap-2">
      <SectionTitle id="kpi-title" title="Results" subtitle={subtitle} />
      {metrics.data ? (
        <div className={`grid grid-cols-2 gap-3 lg:grid-cols-4 ${metrics.refreshing ? 'opacity-80' : ''}`}>
          {TILES.map(({ key, label }) => {
            const data = metrics.data as MetricsSummary;
            return (
              <StatTile
                key={key}
                label={label}
                value={formatCount(data.totals[key])}
                delta={computeDelta(data.totals[key], data.previous[key])}
                period="vs prior 7 days"
                format={formatCount}
                trend={data.series.map((p) => ({
                  label: `${formatDay(p.day, 'weekday')} ${formatDay(p.day)}`,
                  value: p[key],
                }))}
              />
            );
          })}
        </div>
      ) : metrics.error ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-line bg-surface p-4 text-sm text-ink-2">
          <span>Results could not load: {errorMessage(metrics.error)}</span>
          <Button size="sm" onClick={() => void metrics.reload()}>
            Try again
          </Button>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-hidden>
          {TILES.map((t) => (
            <div key={t.key} className="flex flex-col gap-2 rounded-card border border-line bg-surface p-3.5">
              <Skeleton className="h-3.5 w-16" />
              <Skeleton className="h-7 w-12" />
              <Skeleton className="h-3 w-24" />
              <Skeleton className="mt-1 h-8 w-full" />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
