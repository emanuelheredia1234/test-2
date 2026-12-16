import { ArrowRight, Link2, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { Campaign, TrackedLink } from '../../../../shared/types';
import { api } from '../../lib/api';
import { formatCount, plural } from '../../lib/format';
import { useAsyncAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { Badge } from '../ui/Badge';
import { Button, IconButton } from '../ui/Button';
import { Card } from '../ui/Card';
import { useConfirm } from '../ui/ConfirmDialog';
import { CopyButton } from '../ui/CopyButton';
import { EmptyState } from '../ui/EmptyState';
import { LoadingRegion, Skeleton } from '../ui/Skeleton';
import { RelativeTime } from '../ui/RelativeTime';
import { ErrorCard } from './ErrorCard';
import { channelLabel, shortUrl } from './resultsLogic';
import { NewLinkSheet } from './NewLinkSheet';
import { useLinks, usePages } from './useResultsData';

function LinkRow({ link, max, onDeleted }: { link: TrackedLink; max: number; onDeleted: (id: string) => void }) {
  const { confirm, dialog } = useConfirm();
  const remove = useAsyncAction(
    async () => {
      await api.links.remove(link.id);
      onDeleted(link.id);
      toast.success('Link deleted');
    },
    { errorPrefix: 'The link was not deleted' },
  );
  const pct = max > 0 ? (link.clicks / max) * 100 : 0;
  return (
    <li className="flex flex-col gap-2 px-4 py-3.5 sm:px-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="break-words font-semibold leading-snug text-ink">{link.label || link.code}</p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
            <Badge>{channelLabel(link.channel)}</Badge>
            <span>
              Created <RelativeTime iso={link.createdAt} />
            </span>
          </p>
        </div>
        <p className="shrink-0 text-right">
          <span className="block text-lg font-semibold leading-tight tabular-nums text-ink">{formatCount(link.clicks)}</span>
          <span className="text-xs text-ink-3">{link.clicks === 1 ? 'click' : 'clicks'}</span>
        </p>
      </div>
      <div className="h-1.5 w-full rounded-full bg-accent-track" aria-hidden>
        <div className="h-full rounded-full bg-accent" style={{ width: `${pct}%`, minWidth: link.clicks > 0 ? '0.375rem' : 0 }} />
      </div>
      <div className="flex min-w-0 items-center gap-1 rounded-control border border-line bg-surface-2 py-0.5 pl-3 pr-0.5">
        <span className="min-w-0 flex-1 truncate font-mono text-[0.8125rem] text-ink" title={link.url}>
          {shortUrl(link.url)}
        </span>
        <CopyButton text={link.url} label={`Copy short link ${link.code}`} />
        <IconButton
          icon={Trash2}
          size="sm"
          label={`Delete link ${link.label || link.code}`}
          className="text-ink-3 hover:bg-bad-soft hover:text-bad"
          disabled={remove.busy}
          onClick={async () => {
            const ok = await confirm({
              title: 'Delete this tracked link?',
              body: 'Anyone who opens it afterwards gets "not found" instead of your page. Clicks already counted stay in the totals.',
              confirmLabel: 'Delete link',
            });
            if (ok) void remove.run();
          }}
        />
      </div>
      <p className="flex min-w-0 items-center gap-1.5 text-sm text-ink-3">
        <ArrowRight className="size-3.5 shrink-0" aria-hidden />
        <span className="sr-only">Goes to </span>
        <a href={link.targetUrl} target="_blank" rel="noopener noreferrer nofollow" className="min-w-0 truncate hover:text-ink hover:underline" title={link.targetUrl}>
          {shortUrl(link.targetUrl)}
        </a>
      </p>
      {dialog}
    </li>
  );
}

/** Results → Links: every tracked short link with its channel, destination and clicks; create, copy or delete. */
export function LinksPanel({ campaign }: { campaign: Campaign }) {
  const links = useLinks(campaign.id);
  const pages = usePages(campaign.id);
  const [creating, setCreating] = useState(false);
  if (links.error && !links.data) return <ErrorCard what="Tracked links" error={links.error} onRetry={() => void links.reload()} />;
  if (!links.data) {
    return (
      <LoadingRegion label="Loading tracked links">
        <Skeleton className="h-80 w-full rounded-card" />
      </LoadingRegion>
    );
  }
  const list = [...links.data].sort((a, b) => b.clicks - a.clicks || b.createdAt.localeCompare(a.createdAt));
  const max = Math.max(0, ...list.map((l) => l.clicks));
  const total = list.reduce((a, l) => a + l.clicks, 0);
  const newLink = (
    <Button variant="primary" size="sm" icon={Plus} onClick={() => setCreating(true)}>
      New link
    </Button>
  );
  return (
    <div className="flex flex-col gap-3">
      {list.length ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-ink-3">
              {plural(list.length, 'link')} · {plural(total, 'click')} in total, most clicked first
            </p>
            {newLink}
          </div>
          <Card className="overflow-hidden">
            <ul className="divide-y divide-line" aria-label="Tracked links">
              {list.map((l) => (
                <LinkRow key={l.id} link={l} max={max} onDeleted={(id) => links.mutate((prev) => (prev ?? []).filter((x) => x.id !== id))} />
              ))}
            </ul>
          </Card>
        </>
      ) : (
        <Card>
          <EmptyState icon={Link2} title="No tracked links yet" action={newLink}>
            The agent makes a short link for every place it posts, so you can see which ones bring visitors. Make your own for a
            post, newsletter or flyer.
          </EmptyState>
        </Card>
      )}
      <NewLinkSheet
        open={creating}
        onClose={() => setCreating(false)}
        campaign={campaign}
        pages={pages.data ?? []}
        onCreated={(link) => links.mutate((prev) => [link, ...(prev ?? []).filter((x) => x.id !== link.id)])}
      />
    </div>
  );
}
