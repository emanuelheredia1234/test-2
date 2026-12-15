import { Archive, CircleDot, Eye, EyeOff, FilePen, FileText, Globe, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { Campaign, LandingPage } from '../../../../shared/types';
import { api } from '../../lib/api';
import { formatCount } from '../../lib/format';
import { useAsyncAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import type { Tone } from '../../lib/tone';
import { Badge } from '../ui/Badge';
import { Button, IconButton } from '../ui/Button';
import { Card } from '../ui/Card';
import { useConfirm } from '../ui/ConfirmDialog';
import { CopyButton } from '../ui/CopyButton';
import { EmptyState } from '../ui/EmptyState';
import { LoadingRegion, Skeleton } from '../ui/Skeleton';
import { RelativeTime } from '../ui/RelativeTime';
import { ErrorCard } from './ErrorCard';
import { PageEditorSheet } from './PageEditor';
import { PagePreviewSheet } from './PagePreview';
import { formatRate, pageConversion, shortUrl } from './resultsLogic';
import { usePages } from './useResultsData';

const STATUS: Record<LandingPage['status'], { label: string; tone: Tone; icon: typeof Globe }> = {
  published: { label: 'Published', tone: 'good', icon: Globe },
  draft: { label: 'Draft', tone: 'neutral', icon: CircleDot },
  archived: { label: 'Archived', tone: 'neutral', icon: Archive },
};

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink-3">{label}</dt>
      <dd className="text-lg font-semibold leading-tight text-ink">{value}</dd>
    </div>
  );
}

function PageCard({
  page,
  onPreview,
  onEdit,
  onChanged,
  onDeleted,
}: {
  page: LandingPage;
  onPreview: () => void;
  onEdit: () => void;
  onChanged: (p: LandingPage) => void;
  onDeleted: (id: string) => void;
}) {
  const status = STATUS[page.status] ?? STATUS.draft;
  const published = page.status === 'published';
  const { confirm, dialog } = useConfirm();
  const toggle = useAsyncAction(
    async () => {
      const next = published ? 'draft' : 'published';
      const saved = await api.pages.update(page.id, { status: next });
      const { html: _html, ...summary } = saved;
      onChanged(summary);
      toast.success(next === 'published' ? 'Published. The page is live.' : 'Unpublished. Visitors now get "page not found".');
    },
    { errorPrefix: published ? 'The page was not unpublished' : 'The page was not published' },
  );
  const remove = useAsyncAction(
    async () => {
      await api.pages.remove(page.id);
      onDeleted(page.id);
      toast.success('Page deleted');
    },
    { errorPrefix: 'The page was not deleted' },
  );

  return (
    <Card className="flex flex-col gap-4 p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            <Badge tone={status.tone} icon={status.icon}>
              {status.label}
            </Badge>
            <span className="text-xs text-ink-3">
              Updated <RelativeTime iso={page.updatedAt} />
            </span>
          </div>
          <h3 className="break-words font-semibold leading-snug text-ink">{page.title}</h3>
          <div className="mt-1 flex min-w-0 items-center gap-1">
            {published ? (
              <a
                href={page.url}
                target="_blank"
                rel="noopener noreferrer"
                className="min-w-0 truncate text-sm text-accent hover:underline"
                title={page.url}
              >
                {shortUrl(page.url)}
              </a>
            ) : (
              <span className="min-w-0 truncate text-sm text-ink-3" title={page.url}>
                {shortUrl(page.url)} · not public
              </span>
            )}
            {published ? <CopyButton text={page.url} label="Copy page address" /> : null}
          </div>
        </div>
      </div>
      <dl className="grid grid-cols-3 gap-3 rounded-control bg-surface-2 px-3 py-2.5">
        <Figure label="Visits" value={formatCount(page.views)} />
        <Figure label="Sign-ups" value={formatCount(page.submissions)} />
        <Figure label="Converts" value={formatRate(pageConversion(page))} />
      </dl>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" icon={Eye} onClick={onPreview}>
          Preview
        </Button>
        <Button size="sm" icon={FilePen} onClick={onEdit}>
          Edit HTML
        </Button>
        <Button
          size="sm"
          variant={published ? 'secondary' : 'primary'}
          icon={published ? EyeOff : Globe}
          loading={toggle.busy}
          onClick={async () => {
            if (published) {
              const ok = await confirm({
                title: 'Unpublish this page?',
                body: 'Visitors and links that point here will get "page not found" until you publish it again.',
                confirmLabel: 'Unpublish',
              });
              if (!ok) return;
            }
            void toggle.run();
          }}
        >
          {published ? 'Unpublish' : 'Publish'}
        </Button>
        <IconButton
          icon={Trash2}
          size="sm"
          label={`Delete ${page.title}`}
          className="ml-auto text-bad hover:bg-bad-soft hover:text-bad"
          disabled={remove.busy}
          onClick={async () => {
            const ok = await confirm({
              title: 'Delete this page?',
              body: `"${page.title}" is removed for good${published ? ' and its address stops working' : ''}. Leads it collected stay in your inbox.`,
              confirmLabel: 'Delete page',
            });
            if (ok) void remove.run();
          }}
        />
      </div>
      {dialog}
    </Card>
  );
}

/** Results → Pages: the agent's landing pages with their numbers, preview, HTML editor and publish switch. */
export function PagesPanel({ campaign }: { campaign: Campaign }) {
  const pages = usePages(campaign.id);
  const [preview, setPreview] = useState<LandingPage | null>(null);
  const [editing, setEditing] = useState<LandingPage | null>(null);
  const replace = (p: LandingPage) => pages.mutate((prev) => (prev ?? []).map((x) => (x.id === p.id ? { ...x, ...p } : x)));

  if (pages.error && !pages.data) return <ErrorCard what="Landing pages" error={pages.error} onRetry={() => void pages.reload()} />;
  if (!pages.data) {
    return (
      <LoadingRegion label="Loading landing pages">
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-56 w-full rounded-card" />
          ))}
        </div>
      </LoadingRegion>
    );
  }
  const list = pages.data;
  return (
    <div className="flex flex-col gap-4">
      {list.length ? (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {list.map((p) => (
            <PageCard
              key={p.id}
              page={p}
              onPreview={() => setPreview(p)}
              onEdit={() => setEditing(p)}
              onChanged={replace}
              onDeleted={(id) => pages.mutate((prev) => (prev ?? []).filter((x) => x.id !== id))}
            />
          ))}
        </div>
      ) : (
        <Card>
          <EmptyState
            icon={FileText}
            title="No landing pages yet"
            action={
              <Link to="/chat" className="inline-flex min-h-11 items-center rounded-control border border-line-strong bg-surface px-4 font-medium hover:bg-surface-2">
                Ask for one in Chat
              </Link>
            }
          >
            The agent builds a landing page with a sign-up form when its strategy calls for one. You can also ask it to.
          </EmptyState>
        </Card>
      )}
      <PagePreviewSheet page={preview} onClose={() => setPreview(null)} />
      <PageEditorSheet
        page={editing}
        onClose={() => setEditing(null)}
        onSaved={(p) => {
          const { html: _html, ...summary } = p;
          replace(summary);
          setEditing(summary);
        }}
      />
    </div>
  );
}
