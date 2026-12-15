import { ChevronRight, Download, Inbox, UserPlus } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { Campaign, Lead, LeadStatus } from '../../../../shared/types';
import { api } from '../../lib/api';
import { cx } from '../../lib/cx';
import { formatMoney, plural } from '../../lib/format';
import { useMediaQuery } from '../../lib/hooks';
import { TONE_SOFT } from '../ui/Badge';
import { Card } from '../ui/Card';
import { EmptyState } from '../ui/EmptyState';
import { Sheet } from '../ui/Sheet';
import { LoadingRegion, Skeleton } from '../ui/Skeleton';
import { RelativeTime } from '../ui/RelativeTime';
import { ErrorCard } from './ErrorCard';
import { LeadDetail } from './LeadDetail';
import { RecordSaleSheet } from './RecordSaleSheet';
import { countByStatus, LEAD_STATUSES, LEAD_STATUS_VIEW, leadName, leadOrigin, leadStatusView } from './resultsLogic';
import { useLeads, useLinks, usePages } from './useResultsData';

type Filter = LeadStatus | 'all';
const PAGE = 50;

function LeadRow({ lead, origin, selected, onOpen }: { lead: Lead; origin: string; selected: boolean; onOpen: () => void }) {
  const status = leadStatusView(lead.status);
  const name = leadName(lead);
  const Icon = status.icon;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-current={selected || undefined}
        className={cx(
          'flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-2',
          selected && 'bg-accent-soft hover:bg-accent-soft',
        )}
      >
        <span className={cx('mt-0.5 grid size-9 shrink-0 place-items-center rounded-full', TONE_SOFT[status.tone])}>
          <Icon className="size-4" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 truncate font-semibold text-ink">{name}</span>
            <RelativeTime iso={lead.createdAt} className="shrink-0 text-xs text-ink-3" />
          </span>
          {lead.message ? <span className="mt-0.5 block truncate text-sm text-ink-2">{lead.message}</span> : null}
          <span className="mt-1 flex items-center gap-x-2 text-xs text-ink-3">
            <span className="shrink-0 font-medium">
              <span className="sr-only">Status: </span>
              {status.label}
            </span>
            {lead.value !== null ? (
              <>
                <span aria-hidden>·</span>
                <span className="shrink-0 font-semibold text-ink-2">{formatMoney(lead.value)}</span>
              </>
            ) : null}
            <span aria-hidden>·</span>
            <span className="min-w-0 truncate">from {origin}</span>
          </span>
        </span>
        <ChevronRight className="mt-2 size-4 shrink-0 text-ink-3 lg:hidden" aria-hidden />
      </button>
    </li>
  );
}

function LeadsSkeleton() {
  return (
    <LoadingRegion label="Loading leads">
      <Card className="divide-y divide-line">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="flex gap-3 px-4 py-3.5">
            <Skeleton className="size-9 rounded-full" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-4 w-2/5" />
              <Skeleton className="h-3 w-4/5" />
            </div>
          </div>
        ))}
      </Card>
    </LoadingRegion>
  );
}

/** Results → Leads: inbox with a status filter, CSV export and a detail view (sheet on phones, side panel wide). */
export function LeadsPanel({ campaign }: { campaign: Campaign }) {
  const leads = useLeads(campaign.id);
  const pages = usePages(campaign.id);
  const links = useLinks(campaign.id);
  const wide = useMediaQuery('(min-width: 1024px)');
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const filterRaw = params.get('status') ?? 'all';
  const filter: Filter = filterRaw === 'all' || (LEAD_STATUSES as readonly string[]).includes(filterRaw) ? (filterRaw as Filter) : 'all';
  const selectedId = params.get('lead');
  const [limit, setLimit] = useState(PAGE);
  const [saleFor, setSaleFor] = useState<Lead | null>(null);

  const all = leads.data ?? [];
  const counts = useMemo(() => countByStatus(all), [all]);
  const shown = useMemo(() => (filter === 'all' ? all : all.filter((l) => l.status === filter)), [all, filter]);
  const selected = all.find((l) => l.id === selectedId) ?? null;
  const pageList = pages.data ?? [];
  const linkList = links.data ?? [];

  const setParam = (key: string, value: string | null, replace = false, state?: unknown) => {
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (value === null) next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace, state },
    );
  };
  // Opening a lead adds a history entry, so the phone's back gesture closes the detail instead of leaving.
  const openLead = (id: string) => setParam('lead', id, !!selectedId, { leadOpened: true });
  const closeLead = () => {
    if ((location.state as { leadOpened?: boolean } | null)?.leadOpened) navigate(-1);
    else setParam('lead', null, true);
  };
  const update = (lead: Lead) => leads.mutate((prev) => (prev ?? []).map((l) => (l.id === lead.id ? lead : l)));
  const removed = (id: string) => {
    leads.mutate((prev) => (prev ?? []).filter((l) => l.id !== id));
    closeLead();
  };

  const filters: { value: Filter; label: string }[] = [
    { value: 'all', label: 'All' },
    ...LEAD_STATUSES.map((s) => ({ value: s, label: LEAD_STATUS_VIEW[s].label })),
  ];

  const detail = selected ? (
    <LeadDetail
      lead={selected}
      pages={pageList}
      links={linkList}
      onChange={update}
      onDeleted={removed}
      onRecordSale={(l) => setSaleFor(l)}
      headingLevel={wide ? 2 : 3}
    />
  ) : null;

  return (
    <div className="flex flex-col gap-4">
      {leads.data && !all.length ? null : (
        <div className="flex flex-wrap items-center gap-3">
          <div role="radiogroup" aria-label="Show leads" className="flex flex-wrap gap-2">
            {filters.map((f) => {
              const on = f.value === filter;
              return (
                <button
                  key={f.value}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => {
                    setLimit(PAGE);
                    setParam('status', f.value === 'all' ? null : f.value, true);
                  }}
                  className={cx(
                    'inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-sm font-medium transition-colors pointer-coarse:min-h-11',
                    on ? 'border-accent bg-accent-soft text-accent' : 'border-line-strong bg-surface text-ink-2 hover:bg-surface-2',
                  )}
                >
                  {f.label}
                  <span className={cx('tabular-nums text-xs', on ? 'text-accent' : 'text-ink-3')}>{leads.data ? counts[f.value] : ''}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {leads.data ? (
        <div className={cx('grid grid-cols-1 items-start gap-4', wide && 'lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)] xl:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]')}>
          <div className="flex min-w-0 flex-col gap-2">
            <div className={cx('flex items-center justify-between gap-3', !all.length && 'sr-only')}>
              <p className="min-w-0 text-sm text-ink-3" aria-live="polite">
                {filter === 'all' ? plural(all.length, 'lead') : `${plural(shown.length, 'lead')} · ${LEAD_STATUS_VIEW[filter].label.toLowerCase()}`}
                {all.length ? ', newest first' : ''}
              </p>
              {all.length ? (
                <a
                  href={api.leads.exportUrl(campaign.id)}
                  download
                  className="-my-1 inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-control px-2 text-sm font-medium text-accent hover:bg-surface-2"
                >
                  <Download className="size-4" aria-hidden />
                  Export CSV
                </a>
              ) : null}
            </div>
            {shown.length ? (
              <Card className="overflow-hidden">
                <ul className="divide-y divide-line" aria-label="Leads">
                  {shown.slice(0, limit).map((l) => (
                    <LeadRow
                      key={l.id}
                      lead={l}
                      origin={leadOrigin(l, pageList, linkList).label}
                      selected={l.id === selectedId}
                      onOpen={() => openLead(l.id)}
                    />
                  ))}
                </ul>
                {shown.length > limit ? (
                  <button
                    type="button"
                    onClick={() => setLimit((n) => n + PAGE)}
                    className="min-h-12 w-full border-t border-line text-sm font-medium text-accent hover:bg-surface-2"
                  >
                    Show {Math.min(PAGE, shown.length - limit)} more
                  </button>
                ) : null}
              </Card>
            ) : (
              <Card>
                {all.length ? (
                  <EmptyState icon={Inbox} title={`No ${LEAD_STATUS_VIEW[filter as LeadStatus]?.label.toLowerCase() ?? ''} leads`}>
                    Leads you mark as {LEAD_STATUS_VIEW[filter as LeadStatus]?.label.toLowerCase() ?? 'this'} show up here.
                  </EmptyState>
                ) : (
                  <EmptyState icon={UserPlus} title="No leads yet">
                    When someone fills in a form on one of the agent&rsquo;s landing pages, they appear here straight away, and you get a
                    notification if you set one up in Settings.
                  </EmptyState>
                )}
              </Card>
            )}
          </div>
          {wide ? (
            <Card className="sticky top-8 max-h-[calc(100dvh-4rem)] overflow-y-auto p-5">
              {detail ?? (
                <EmptyState icon={Inbox} title="Pick a lead">
                  Their details, where they came from, notes and deal value open here.
                </EmptyState>
              )}
            </Card>
          ) : null}
        </div>
      ) : leads.error ? (
        <ErrorCard what="Leads" error={leads.error} onRetry={() => void leads.reload()} />
      ) : (
        <LeadsSkeleton />
      )}

      {!wide ? (
        <Sheet open={!!selected} onClose={closeLead} title="Lead">
          {detail}
        </Sheet>
      ) : null}

      <RecordSaleSheet
        open={!!saleFor}
        onClose={() => setSaleFor(null)}
        campaign={campaign}
        leads={all}
        lead={saleFor}
        onRecorded={(_c, won) => {
          if (won) update(won);
        }}
      />
      {selected === null && selectedId && leads.data ? <MissingLead onClear={() => setParam('lead', null, true)} /> : null}
    </div>
  );
}

function MissingLead({ onClear }: { onClear: () => void }) {
  return (
    <p className="text-sm text-ink-3" role="status">
      That lead is no longer in the inbox.{' '}
      <button type="button" className="font-medium text-accent underline" onClick={onClear}>
        Close
      </button>
    </p>
  );
}

