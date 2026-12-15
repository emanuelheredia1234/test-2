import { Brain, Plus, RefreshCw, Search, SearchX, Star, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { MEMORY_KINDS, type Campaign, type Memory, type MemoryKind } from '../../../../shared/types';
import { api } from '../../lib/api';
import { useAppState } from '../../lib/appState';
import { cx } from '../../lib/cx';
import { formatCount, hostOf } from '../../lib/format';
import { useResource } from '../../lib/hooks';
import { useLiveEvent } from '../../lib/live';
import { markdownToText } from '../../lib/markdown';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { EmptyState } from '../ui/EmptyState';
import { TextInput } from '../ui/Field';
import { RelativeTime } from '../ui/RelativeTime';
import { Segmented } from '../ui/Segmented';
import { LoadingRegion, Skeleton } from '../ui/Skeleton';
import { CORE_IMPORTANCE, countByKind, KIND_META, originOf } from './logic';
import { MemorySheet } from './MemorySheet';

type KindFilter = MemoryKind | 'all';
type StatusFilter = 'active' | 'archived';

const LIMIT = 500;

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** The agent's long-term memory: filter by kind, search, read, add, edit, archive. Live through memory.saved. */
export function MemoryLibrary({ campaign }: { campaign: Campaign | null }) {
  const { state } = useAppState();
  const [kind, setKind] = useState<KindFilter>('all');
  const [status, setStatus] = useState<StatusFilter>('active');
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim(), 300);
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const scope = campaign?.id;

  const base = useResource(`memories:${scope ?? 'all'}:${status}`, (signal) =>
    api.memories.list({ campaignId: scope, status, limit: LIMIT }, signal),
  );
  const search = useResource(q ? `memories:${scope ?? 'all'}:${status}:q:${q}` : null, (signal) =>
    api.memories.list({ campaignId: scope, status, q, limit: 200 }, signal),
  );

  // The agent saves memories while it works: refresh (debounced) when it announces one.
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLiveEvent(['memory.saved'], () => {
    if (reloadTimer.current) clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(() => {
      void base.reload();
      if (q) void search.reload();
    }, 400);
  });
  useEffect(
    () => () => {
      if (reloadTimer.current) clearTimeout(reloadTimer.current);
    },
    [],
  );

  const source = q ? search : base;
  const all = source.data ?? [];
  const counts = countByKind(all);
  const shown = kind === 'all' ? all : all.filter((m) => m.kind === kind);
  const opened = useMemo(() => [...(base.data ?? []), ...(search.data ?? [])].find((m) => m.id === openId) ?? null, [base.data, search.data, openId]);

  const campaignName = (id: string | null) => (id === null ? 'Every product' : (state.campaigns.find((c) => c.id === id)?.name ?? 'One product'));

  const applyChange = (m: Memory) => {
    const fits = m.status === status && (!scope || m.campaignId === null || m.campaignId === scope);
    const merge = (list: Memory[] | undefined) => {
      const cur = list ?? [];
      const without = cur.filter((x) => x.id !== m.id);
      if (!fits) return without;
      return cur.some((x) => x.id === m.id) ? cur.map((x) => (x.id === m.id ? m : x)) : [m, ...cur];
    };
    base.mutate(merge);
    if (q) search.mutate(merge);
    if (!fits && openId === m.id) setOpenId(null);
  };

  const applyDelete = (id: string) => {
    base.mutate((l) => (l ?? []).filter((x) => x.id !== id));
    if (q) search.mutate((l) => (l ?? []).filter((x) => x.id !== id));
    setOpenId(null);
  };

  return (
    <section aria-labelledby="library-title" className="flex min-w-0 flex-col gap-3">
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 id="library-title" className="text-[1.0625rem] font-semibold tracking-tight">
            What it knows
          </h2>
          <p className="text-sm text-ink-3">{campaign ? `Memories for ${campaign.name} and every product.` : 'Every memory it keeps.'}</p>
        </div>
        <Button size="sm" variant="primary" icon={Plus} onClick={() => setAdding(true)} className="shrink-0">
          Add
        </Button>
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
          <TextInput
            type="search"
            aria-label="Search memories"
            placeholder="Search what it knows"
            enterKeyHint="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="pl-10 pr-11 [&::-webkit-search-cancel-button]:hidden"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery('')}
              className="absolute inset-y-0 right-0 grid w-11 place-items-center rounded-r-control text-ink-3 hover:text-ink"
            >
              <X className="size-4" aria-hidden />
            </button>
          ) : null}
        </div>
        <Segmented
          label="Show"
          value={status}
          options={[
            { value: 'active', label: 'In use' },
            { value: 'archived', label: 'Archived' },
          ]}
          onChange={setStatus}
          className="w-full sm:w-56 sm:shrink-0"
        />
      </div>

      <div role="group" aria-label="Filter by kind" className="no-scrollbar -mx-4 flex gap-1.5 overflow-x-auto px-4 sm:mx-0 sm:flex-wrap sm:px-0">
        {(['all', ...MEMORY_KINDS] as KindFilter[]).map((k) => {
          const active = kind === k;
          const Icon = k === 'all' ? Brain : KIND_META[k].icon;
          return (
            <button
              key={k}
              type="button"
              aria-pressed={active}
              onClick={() => setKind(k)}
              className={cx(
                'inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-sm font-medium transition-colors pointer-coarse:min-h-11',
                active ? 'border-accent bg-accent-soft text-accent' : 'border-line bg-surface text-ink-2 hover:border-line-strong hover:text-ink',
              )}
            >
              <Icon className="size-4" aria-hidden />
              {k === 'all' ? 'All' : KIND_META[k].plural}
              <span className={cx('tabular-nums', active ? 'text-accent' : 'text-ink-3')}>{source.data ? formatCount(counts[k]) : ''}</span>
            </button>
          );
        })}
      </div>

      <div aria-live="polite" className="sr-only">
        {source.data && q ? `${shown.length} ${shown.length === 1 ? 'memory matches' : 'memories match'} “${q}”` : ''}
      </div>

      {source.loading ? (
        <LoadingRegion label="Loading memories">
          <div className="flex flex-col gap-2">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-24 w-full rounded-card" />
            ))}
          </div>
        </LoadingRegion>
      ) : source.error && !source.data ? (
        <Card>
          <EmptyState
            icon={Brain}
            title="Could not load its memory"
            action={
              <Button icon={RefreshCw} onClick={() => void source.reload()}>
                Try again
              </Button>
            }
          >
            Check your connection, then try again.
          </EmptyState>
        </Card>
      ) : shown.length === 0 ? (
        <Card>
          {q ? (
            <EmptyState
              icon={SearchX}
              title={`Nothing matches “${q}”`}
              action={
                <Button variant="ghost" onClick={() => setQuery('')}>
                  Clear search
                </Button>
              }
            >
              Try another word{kind !== 'all' ? ' or show all kinds' : ''}.
            </EmptyState>
          ) : status === 'archived' ? (
            <EmptyState icon={Brain} title="Nothing archived">
              Memories you or the agent archive are kept here, out of its way.
            </EmptyState>
          ) : kind !== 'all' ? (
            <EmptyState
              icon={KIND_META[kind].icon}
              title={`No ${KIND_META[kind].plural.toLowerCase()} yet`}
              action={
                <Button icon={Plus} onClick={() => setAdding(true)}>
                  Add one
                </Button>
              }
            >
              {KIND_META[kind].body}
            </EmptyState>
          ) : (
            <EmptyState
              icon={Brain}
              title="Nothing learned yet"
              action={
                <Button icon={Plus} onClick={() => setAdding(true)}>
                  Add a memory
                </Button>
              }
            >
              It saves lessons, skills and facts as it works. Teach it something to get it started.
            </EmptyState>
          )}
        </Card>
      ) : (
        <ul className={cx('flex flex-col gap-2 transition-opacity', source.refreshing && 'opacity-70')} aria-label="Memories">
          {shown.map((m) => (
            <li key={m.id}>
              <MemoryRow memory={m} onOpen={() => setOpenId(m.id)} campaignName={campaignName} />
            </li>
          ))}
        </ul>
      )}
      {shown.length >= LIMIT && !q ? (
        <p className="text-center text-sm text-ink-3">Showing the {formatCount(LIMIT)} most important. Search to find older ones.</p>
      ) : null}

      <MemorySheet
        open={openId !== null && opened !== null}
        memory={opened}
        campaign={campaign}
        campaignName={campaignName}
        onClose={() => setOpenId(null)}
        onChanged={applyChange}
        onDeleted={applyDelete}
      />
      <MemorySheet
        open={adding}
        memory={null}
        campaign={campaign}
        campaignName={campaignName}
        defaultKind={kind === 'all' ? 'fact' : kind}
        onClose={() => setAdding(false)}
        onChanged={(m) => {
          applyChange(m);
          if (kind !== 'all' && kind !== m.kind) setKind('all');
        }}
        onDeleted={applyDelete}
      />
    </section>
  );
}

function MemoryRow({ memory: m, onOpen, campaignName }: { memory: Memory; onOpen: () => void; campaignName: (id: string | null) => string }) {
  const meta = KIND_META[m.kind];
  const Icon = meta.icon;
  const preview = markdownToText(m.content, 220);
  return (
    <button
      type="button"
      onClick={onOpen}
      data-memory-row
      className="flex w-full items-start gap-3 rounded-card border border-line bg-surface p-3.5 text-left shadow-card transition-colors hover:border-line-strong"
    >
      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-accent-soft text-accent" aria-hidden>
        <Icon className="size-4.5" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-start gap-2">
          <span className="line-clamp-2 min-w-0 flex-1 break-words font-semibold text-ink">{m.title}</span>
          {m.importance >= CORE_IMPORTANCE ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-warn-soft px-2 py-0.5 text-xs font-semibold text-warn">
              <Star className="size-3" aria-hidden />
              Core
            </span>
          ) : null}
        </span>
        {preview ? <span className="line-clamp-2 break-words text-sm text-ink-2">{preview}</span> : null}
        <span className="mt-1 flex flex-wrap gap-x-1.5 text-xs text-ink-3">
          <span className="font-medium text-ink-2">{meta.label}</span>
          <MetaItem>{originOf(m)}</MetaItem>
          {m.source ? <MetaItem className="max-w-[14rem] truncate">{/^https?:/i.test(m.source) ? hostOf(m.source) : m.source}</MetaItem> : null}
          <MetaItem>{m.campaignId === null ? 'Every product' : campaignName(m.campaignId)}</MetaItem>
          <MetaItem>
            <RelativeTime iso={m.updatedAt} />
          </MetaItem>
        </span>
      </span>
    </button>
  );
}

/** A meta entry that carries its own separator, so a wrapped line never starts or ends with a stray dot. */
function MetaItem({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <span className={`whitespace-nowrap ${className}`}>
      <span aria-hidden className="mr-1.5">
        ·
      </span>
      {children}
    </span>
  );
}
