import { Download, FileText, Globe, ImageIcon, RefreshCw, Trash2, Upload } from 'lucide-react';
import { useState } from 'react';
import type { Campaign, FileMeta } from '../../../../../shared/types';
import { api } from '../../../lib/api';
import { useAppState } from '../../../lib/appState';
import { formatBytes, hostOf, plural } from '../../../lib/format';
import { useAsyncAction, useResource } from '../../../lib/hooks';
import { toast } from '../../../lib/toast';
import { Button, IconButton } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { useConfirm } from '../../ui/ConfirmDialog';
import { FilePicker } from '../../ui/FilePicker';
import { RelativeTime } from '../../ui/RelativeTime';
import { Skeleton } from '../../ui/Skeleton';
import { SectionHeading } from '../FormCard';

const KIND_TEXT: Record<FileMeta['kind'], string> = { upload: 'Your file', asset: 'Made by the agent', download: 'Downloaded' };

/** Website + files the agent learns the product from: list, download, upload, remove, and "re-read my sources". */
export function SourcesCard({ campaign }: { campaign: Campaign }) {
  const { upsertCampaign } = useAppState();
  const files = useResource(`files:${campaign.id}`, (signal) => api.campaigns.files(campaign.id, signal));
  const [picked, setPicked] = useState<File[]>([]);
  const { confirm, dialog } = useConfirm();
  const upload = useAsyncAction((list: File[]) => api.campaigns.uploadFiles(campaign.id, list), { errorPrefix: 'Upload failed' });
  const remove = useAsyncAction((id: string) => api.files.remove(id), { errorPrefix: 'Could not remove the file' });
  const reread = useAsyncAction(() => api.campaigns.reonboard(campaign.id), { errorPrefix: 'Could not start re-reading' });

  const onUpload = async () => {
    const added = await upload.run(picked);
    if (!added) return;
    files.mutate((l) => [...(l ?? []), ...added]);
    setPicked([]);
    toast.info(`${plural(added.length, 'file')} added. Re-read your sources so the brief uses them.`, {
      label: 'Re-read now',
      run: () => void onReread(false),
    });
  };

  const onRemove = async (f: FileMeta) => {
    const ok = await confirm({
      title: `Remove ${f.name}?`,
      body:
        f.kind === 'asset' && f.isPublic
          ? 'This is a public asset: pages or posts that show it will lose the picture. The file is deleted for good.'
          : 'The file is deleted for good. What the agent already learned from it stays in its brief and memory.',
      confirmLabel: 'Remove file',
    });
    if (!ok) return;
    const before = files.data;
    files.mutate((l) => (l ?? []).filter((x) => x.id !== f.id));
    if (await remove.run(f.id)) toast.success(`Removed ${f.name}`);
    else if (before) files.mutate(before);
  };

  const onReread = async (ask = true) => {
    if (ask) {
      const ok = await confirm({
        title: 'Re-read your sources?',
        body: 'On its next cycle the agent reads your website and files again and rebuilds the product brief. Edits you made to the brief may be replaced.',
        confirmLabel: 'Re-read my sources',
        danger: false,
      });
      if (!ok) return;
    }
    const updated = await reread.run();
    if (!updated) return;
    upsertCampaign(updated);
    toast.success(updated.status === 'active' ? 'It will re-read your sources on its next cycle.' : 'It will re-read your sources once the product is selling.');
  };

  const list = files.data ?? [];
  const reading = !campaign.onboardedAt;
  return (
    <Card className="flex flex-col gap-4 p-4 sm:p-5" aria-labelledby="sources-title">
      <SectionHeading
        id="sources-title"
        title="Sources"
        description="Where it learns about the product. It turns these into the brief below."
        action={
          <Button size="sm" icon={RefreshCw} loading={reread.busy} onClick={() => void onReread()}>
            Re-read my sources
          </Button>
        }
      />
      <p className="text-sm text-ink-2" aria-live="polite">
        {reading ? (
          campaign.status === 'active' ? (
            'Reading your sources now: the brief and strategy appear when it is done.'
          ) : (
            'It reads your sources when the product starts selling.'
          )
        ) : (
          <>
            Last read <RelativeTime iso={campaign.onboardedAt} />.
          </>
        )}
      </p>

      <ul className="flex flex-col gap-2" aria-label="Sources">
        <li className="flex min-h-12 items-center gap-3 rounded-control bg-surface-2 px-3 py-2">
          <Globe className="size-4 shrink-0 text-ink-3" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">Website</span>
            <span className="block truncate text-sm text-ink-3">{campaign.sourceUrl ? hostOf(campaign.sourceUrl) : 'None: add one above'}</span>
          </span>
        </li>
        {files.loading ? (
          <li>
            <Skeleton className="h-12 w-full" />
          </li>
        ) : null}
        {list.map((f) => (
          <li key={f.id} className="flex min-h-12 items-center gap-3 rounded-control bg-surface-2 py-1 pl-3 pr-1">
            {f.mime.startsWith('image/') ? (
              <ImageIcon className="size-4 shrink-0 text-ink-3" aria-hidden />
            ) : (
              <FileText className="size-4 shrink-0 text-ink-3" aria-hidden />
            )}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{f.name}</span>
              <span className="block truncate text-xs text-ink-3">
                {formatBytes(f.size)} · {KIND_TEXT[f.kind]}
                {f.kind === 'upload' && !f.hasText && !f.mime.startsWith('image/') ? ' · no readable text' : ''}
                {f.isPublic ? ' · public' : ''}
              </span>
            </span>
            <a
              href={api.files.downloadUrl(f.id)}
              download={f.name}
              aria-label={`Download ${f.name}`}
              title={`Download ${f.name}`}
              className="grid size-9 shrink-0 place-items-center rounded-control text-ink-2 hover:bg-surface-3 hover:text-ink pointer-coarse:size-11"
            >
              <Download className="size-4" aria-hidden />
            </a>
            <IconButton icon={Trash2} label={`Remove ${f.name}`} size="sm" onClick={() => void onRemove(f)} />
          </li>
        ))}
        {files.error && !files.data ? (
          <li className="flex items-center gap-2 text-sm text-bad">
            Could not load the files.
            <Button size="sm" variant="ghost" onClick={() => void files.reload()}>
              Try again
            </Button>
          </li>
        ) : null}
      </ul>
      {!files.loading && list.length === 0 && !files.error ? (
        <p className="text-sm text-ink-3">No files yet. Price lists, brochures and FAQs help it answer buyers’ questions.</p>
      ) : null}

      <div className="flex flex-col gap-2">
        <FilePicker files={picked} onChange={setPicked} label="Add files" />
        {picked.length ? (
          <div>
            <Button variant="primary" icon={Upload} loading={upload.busy} onClick={() => void onUpload()}>
              Upload {plural(picked.length, 'file')}
            </Button>
          </div>
        ) : null}
      </div>
      {dialog}
    </Card>
  );
}
