import { BadgeDollarSign, ChartNoAxesColumn, FileText, Link2, Minus, Radio, Table2, TrendingDown, TrendingUp } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { Campaign, MetricsSummary } from '../../../../shared/types';
import { useAppState } from '../../lib/appState';
import { cx } from '../../lib/cx';
import { computeDelta, formatCount, formatMoney, formatUsd, plural, type Delta } from '../../lib/format';
import { useStoredState } from '../../lib/hooks';
import { Button } from '../ui/Button';
import { Card, SectionTitle } from '../ui/Card';
import { EmptyState } from '../ui/EmptyState';
import { Segmented } from '../ui/Segmented';
import { LoadingRegion, Skeleton } from '../ui/Skeleton';
import { ConnectCheckout } from './ConnectCheckout';
import { ErrorCard } from './ErrorCard';
import { MetricChart } from './MetricChart';
import { RankedBars } from './RankedBars';
import { RecordSaleSheet } from './RecordSaleSheet';
import { channelLabel, formatRate, funnel, METRICS, ratio, revenueView, type MetricKey, type RevenueView } from './resultsLogic';
import { useLeads, useMetrics } from './useResultsData';

const RANGES = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
] as const;
type Range = (typeof RANGES)[number]['value'];

const TILE_ORDER: readonly MetricKey[] = ['views', 'clicks', 'leads', 'conversions', 'revenue', 'costUsd'];

const money = (v: number) => formatUsd(v);
const moneyTick = (v: number) => (v >= 10_000 ? `$${formatCount(v)}` : formatUsd(v, { whole: true }).replace(/\.00$/, ''));
/** Revenue amounts: in the sales' currency, or plain numbers when amounts of several currencies are added up. */
const revenueFormat = (r: RevenueView) => (v: number) =>
  r.mixed ? v.toLocaleString(undefined, { maximumFractionDigits: 2 }) : formatMoney(v, r.currency);
const revenueTick = (r: RevenueView) => (v: number) =>
  r.mixed || v >= 10_000 ? formatCount(v) : formatMoney(v, r.currency).replace(/[.,]00$/, '');

function DeltaLine({ delta, upIsGood, period }: { delta: Delta; upIsGood: boolean; period: string }) {
  const good = delta.direction === 'new' || (delta.direction === 'up' && upIsGood) || (delta.direction === 'down' && !upIsGood);
  const bad = (delta.direction === 'down' && upIsGood) || (delta.direction === 'up' && !upIsGood);
  const Icon = delta.direction === 'down' ? TrendingDown : delta.direction === 'flat' ? Minus : TrendingUp;
  return (
    <p className="flex flex-wrap items-center gap-x-1 text-xs">
      <span className={cx('inline-flex items-center gap-0.5 font-semibold', good ? 'text-good' : bad ? 'text-bad' : 'text-ink-3')}>
        <Icon className="size-3.5" aria-hidden />
        {delta.label}
      </span>
      <span className="text-ink-3">{period}</span>
    </p>
  );
}

/** A stat tile that also picks the chart's metric (radio in the "Chart" group). */
function MetricTile({
  metric,
  data,
  selected,
  onSelect,
  extra,
}: {
  metric: MetricKey;
  data: MetricsSummary;
  selected: boolean;
  onSelect: () => void;
  extra: string | null;
}) {
  const def = METRICS[metric];
  // Revenue is shown in its own currency; with sales in several currencies, the main one (the rest in the line below).
  const revenue = metric === 'revenue' ? revenueView(data) : null;
  const value = revenue ? revenue.revenue : data.totals[metric];
  const previous = revenue ? revenue.previous : data.previous[metric];
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cx(
        'flex min-w-0 flex-col gap-1 rounded-card border bg-surface p-3.5 text-left shadow-card transition-colors',
        selected ? 'border-accent ring-1 ring-accent' : 'border-line hover:border-line-strong',
      )}
    >
      <span className="flex items-center justify-between gap-2">
        <span className="truncate text-sm text-ink-2">{def.label}</span>
        {selected ? <ChartNoAxesColumn className="size-4 shrink-0 text-accent" aria-label="In the chart" /> : null}
      </span>
      <span className="text-[1.625rem] font-semibold leading-tight tracking-tight text-ink">
        {revenue ? formatMoney(value, revenue.currency) : def.money ? formatUsd(value) : formatCount(value)}
      </span>
      <DeltaLine delta={computeDelta(value, previous)} upIsGood={def.upIsGood} period={`vs prior ${data.days} days`} />
      {extra ? <span className="truncate text-xs text-ink-3">{extra}</span> : null}
    </button>
  );
}

function tileExtra(metric: MetricKey, data: MetricsSummary): string | null {
  const steps = funnel(data.totals);
  const step = steps.find((s) => s.key === metric);
  if (step?.rateOf) {
    return step.rate === null ? `No ${step.rateOf.replace(/^of /, '')} yet` : `${formatRate(step.rate)} ${step.rateOf}`;
  }
  if (metric === 'views') {
    return data.totals.views ? `${formatRate(ratio(data.totals.conversions, data.totals.views))} end in a sale` : 'Landing page views';
  }
  if (metric === 'revenue') {
    const r = revenueView(data);
    if (r.others.length) return `Also ${r.others.map((o) => formatMoney(o.revenue, o.currency)).join(', ')}`;
    if (r.mixed) return `Only ${r.currency} now; before, other currencies too`;
    const avg = ratio(r.revenue, r.sales);
    return avg === null ? 'No sales yet' : `${formatMoney(avg, r.currency)} per sale`;
  }
  if (metric === 'costUsd') {
    const perLead = ratio(data.totals.costUsd, data.totals.leads);
    return perLead === null ? 'No leads yet' : `${formatUsd(perLead)} per lead`;
  }
  return null;
}

function OverviewSkeleton() {
  return (
    <LoadingRegion label="Loading results">
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
          {TILE_ORDER.map((k) => (
            <div key={k} className="flex flex-col gap-2 rounded-card border border-line bg-surface p-3.5">
              <Skeleton className="h-3.5 w-16" />
              <Skeleton className="h-7 w-14" />
              <Skeleton className="h-3 w-24" />
            </div>
          ))}
        </div>
        <Skeleton className="h-72 w-full rounded-card" />
      </div>
    </LoadingRegion>
  );
}

function Breakdowns({ data }: { data: MetricsSummary }) {
  const channels = data.byChannel.filter((c) => c.clicks > 0 || c.leads > 0);
  const links = data.topLinks;
  const pages = data.topPages;
  return (
    <section aria-labelledby="working-title" className="flex flex-col gap-2">
      <SectionTitle id="working-title" title="What is working" subtitle="Where clicks, sign-ups and visits come from" />
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <Card className="flex min-w-0 flex-col gap-3 p-4">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Radio className="size-4 text-ink-3" aria-hidden /> By channel
            <span className="font-normal text-ink-3">· last {data.days} days</span>
          </h3>
          {channels.length ? (
            <RankedBars
              label="Link clicks by channel"
              rows={channels.map((c) => ({
                key: c.channel,
                label: channelLabel(c.channel),
                value: c.clicks,
                valueText: plural(c.clicks, 'click'),
                detail: `${plural(c.leads, 'lead')}${c.clicks ? ` · ${formatRate(ratio(c.leads, c.clicks))} of clicks` : ''}`,
              }))}
            />
          ) : (
            <p className="text-sm text-ink-3">No clicks in this period yet. Channels show up once people use the agent&rsquo;s tracked links.</p>
          )}
        </Card>
        <Card className="flex min-w-0 flex-col gap-3 p-4">
          <h3 className="flex items-center justify-between gap-2 text-sm font-semibold">
            <span className="flex items-center gap-2">
              <Link2 className="size-4 text-ink-3" aria-hidden /> Top links
              <span className="font-normal text-ink-3">· all time</span>
            </span>
            <Link to="links" className="text-sm font-medium text-accent hover:underline">
              All links
            </Link>
          </h3>
          {links.length ? (
            <RankedBars
              label="Tracked links by clicks"
              rows={links.slice(0, 5).map((l) => ({
                key: l.code,
                label: l.label || l.code,
                value: l.clicks,
                valueText: formatCount(l.clicks),
                detail: channelLabel(l.channel),
              }))}
            />
          ) : (
            <p className="text-sm text-ink-3">No tracked links yet. The agent creates one for every place it posts.</p>
          )}
        </Card>
        <Card className="flex min-w-0 flex-col gap-3 p-4">
          <h3 className="flex items-center justify-between gap-2 text-sm font-semibold">
            <span className="flex items-center gap-2">
              <FileText className="size-4 text-ink-3" aria-hidden /> Landing pages
              <span className="font-normal text-ink-3">· all time</span>
            </span>
            <Link to="pages" className="text-sm font-medium text-accent hover:underline">
              All pages
            </Link>
          </h3>
          {pages.length ? (
            <RankedBars
              label="Landing pages by visits"
              rows={pages.slice(0, 5).map((p) => ({
                key: p.slug,
                label: p.title || `/p/${p.slug}`,
                value: p.views,
                valueText: plural(p.views, 'visit'),
                detail: `${plural(p.submissions, 'sign-up')} · ${formatRate(ratio(p.submissions, p.views))} of visits`,
              }))}
            />
          ) : (
            <p className="text-sm text-ink-3">No landing pages yet. The agent builds one when its strategy calls for it.</p>
          )}
        </Card>
      </div>
    </section>
  );
}

/** Results → Overview: range switch, the funnel tiles, the daily chart, what is working, and sales. */
export function Overview({ campaign }: { campaign: Campaign }) {
  const { state } = useAppState();
  const [rangeRaw, setRange] = useStoredState('rm.results.range', '7');
  const range: Range = RANGES.some((r) => r.value === rangeRaw) ? (rangeRaw as Range) : '7';
  const [metricRaw, setMetric] = useStoredState('rm.results.metric', 'views');
  const metric: MetricKey = metricRaw in METRICS ? (metricRaw as MetricKey) : 'views';
  const [table, setTable] = useState(false);
  const [saleOpen, setSaleOpen] = useState(false);
  const metrics = useMetrics(campaign.id, Number(range));
  const leads = useLeads(campaign.id);
  const data = metrics.data;
  const def = METRICS[metric];
  const revenue = data && metric === 'revenue' ? revenueView(data) : null;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented label="Time range" value={range} options={RANGES} onChange={setRange} className="w-full sm:w-auto sm:min-w-72" />
        <Button icon={BadgeDollarSign} onClick={() => setSaleOpen(true)} className="max-sm:hidden">
          Record a sale
        </Button>
      </div>

      {data ? (
        <div className={cx('flex flex-col gap-6 transition-opacity', metrics.refreshing && 'opacity-70')} aria-busy={metrics.refreshing || undefined}>
          <section aria-labelledby="totals-title" className="flex flex-col gap-2">
            <h2 id="totals-title" className="sr-only">
              Totals for the last {data.days} days
            </h2>
            <div role="radiogroup" aria-label="Metric shown in the chart" className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
              {TILE_ORDER.map((k) => (
                <MetricTile key={k} metric={k} data={data} selected={k === metric} onSelect={() => setMetric(k)} extra={tileExtra(k, data)} />
              ))}
            </div>
          </section>

          <Card className="flex flex-col gap-3 p-4 sm:p-5" aria-labelledby="chart-title">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 id="chart-title" className="font-semibold text-ink">
                  {def.perDay}
                </h2>
                <p className="text-sm text-ink-3">
                  {revenue?.mixed
                    ? `Last ${data.days} days · sales in several currencies, added up as they are`
                    : `Last ${data.days} days · pick a tile to switch`}
                </p>
              </div>
              <Button size="sm" variant="ghost" icon={Table2} aria-pressed={table} onClick={() => setTable((t) => !t)}>
                {table ? 'Hide table' : 'Table'}
              </Button>
            </div>
            {data.series.some((p) => p[metric] > 0) || table ? (
              <MetricChart
                points={data.series.map((p) => ({ day: p.day, value: p[metric] }))}
                name={def.label}
                format={revenue ? revenueFormat(revenue) : def.money ? money : formatCount}
                formatTick={revenue ? revenueTick(revenue) : def.money ? moneyTick : formatCount}
                integer={!def.money && !revenue}
                showTable={table}
              />
            ) : (
              <EmptyState icon={ChartNoAxesColumn} title={`No ${def.label.toLowerCase()} in the last ${data.days} days`}>
                {metric === 'conversions' || metric === 'revenue'
                  ? 'Sales appear here once your checkout reports them, or when you record one by hand.'
                  : metric === 'costUsd'
                    ? 'AI spend shows up once the agent starts working.'
                    : 'The agent is still building its first pages and links. Numbers arrive as people find them.'}
              </EmptyState>
            )}
          </Card>

          <Breakdowns data={data} />
        </div>
      ) : metrics.error ? (
        <ErrorCard what="Results" error={metrics.error} onRetry={() => void metrics.reload()} />
      ) : (
        <OverviewSkeleton />
      )}

      <section aria-labelledby="sales-title" className="flex flex-col gap-2">
        <SectionTitle
          id="sales-title"
          title="Recording sales"
          subtitle="Sold something the agent could not see? Add it by hand."
          action={
            <Button size="sm" icon={BadgeDollarSign} onClick={() => setSaleOpen(true)}>
              Record a sale
            </Button>
          }
        />
        <ConnectCheckout campaign={campaign} publicBaseUrl={state.publicBaseUrl} />
      </section>

      <RecordSaleSheet
        open={saleOpen}
        onClose={() => setSaleOpen(false)}
        campaign={campaign}
        leads={leads.data ?? []}
        onRecorded={(_c, won) => {
          if (won) leads.mutate((prev) => (prev ?? []).map((l) => (l.id === won.id ? won : l)));
          void metrics.reload();
        }}
      />
    </div>
  );
}
