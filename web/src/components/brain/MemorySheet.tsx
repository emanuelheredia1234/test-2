import { Archive, ArchiveRestore, ExternalLink, Pencil, Star, StarOff, Trash2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { Campaign, Memory, MemoryKind } from '../../../../shared/types';
import { api } from '../../lib/api';
import { formatDateTime, plural } from '../../lib/format';
import { useAsyncAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { Badge } from '../ui/Badge';
import { Button, IconButton } from '../ui/Button';
import { useConfirm } from '../ui/ConfirmDialog';
import { Markdown } from '../ui/Markdown';
import { Sheet } from '../ui/Sheet';
import { CORE_IMPORTANCE, importanceText, KIND_META, originOf, sourceLink } from './logic';
import { MemoryForm } from './MemoryForm';

/**
 * One memory in full (sanitised Markdown), with where it came from, and edit / core / archive / delete.
 * With `memory === null` it opens straight into the "add" form.
 */
export function MemorySheet({
  open,
  memory,
  campaign,
  campaignName,
  defaultKind,
  onClose,
  onChanged,
  onDeleted,
}: {
  open: boolean;
  memory: Memory | null;
  campaign: Campaign | null;
  campaignName: (id: string | null) => string;
  defaultKind?: MemoryKind;
  onClose: () => void;
  onChanged: (memory: Memory) => void;
  onDeleted: (id: string) => void;
}) {
  const [editing, setEditing] = useState(memory === null);
  const [saving, setSaving] = useState(false);
  const { confirm, dialog } = useConfirm();
  const patch = useAsyncAction((id: string, body: Parameters<typeof api.memories.update>[1]) => api.memories.update(id, body), {
    errorPrefix: 'Could not update the memory',
  });
  const remove = useAsyncAction((id: string) => api.memories.remove(id), {
    errorPrefix: 'Could not delete the memory',
  });

  useEffect(() => {
    if (open) setEditing(memory === null);
  }, [open, memory?.id, memory]);

  const formId = 'memory-form';
  const title = memory === null ? 'Add a memory' : editing ? 'Edit memory' : memory.title;

  const update = async (body: Parameters<typeof api.memories.update>[1], message: string) => {
    if (!memory) return;
    const next = await patch.run(memory.id, body);
    if (next) {
      onChanged(next);
      toast.success(message);
    }
  };

  const footer = editing ? (
    <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
      <Button variant="ghost" onClick={() => (memory ? setEditing(false) : onClose())} disabled={saving}>
        Cancel
      </Button>
      <Button type="submit" form={formId} variant="primary" loading={saving}>
        {memory ? 'Save memory' : 'Add memory'}
      </Button>
    </div>
  ) : memory ? (
    <div className="flex items-start gap-2">
      <div className="flex min-w-0 flex-1 flex-wrap gap-2">
        <Button size="sm" icon={Pencil} onClick={() => setEditing(true)}>
          Edit
        </Button>
        {memory.status === 'active' ? (
          <Button
            size="sm"
            icon={memory.importance >= CORE_IMPORTANCE ? StarOff : Star}
            loading={patch.busy}
            onClick={() =>
              void update(
                {
                  importance: memory.importance >= CORE_IMPORTANCE ? 3 : CORE_IMPORTANCE,
                },
                memory.importance >= CORE_IMPORTANCE ? 'No longer a core principle' : 'Marked as a core principle',
              )
            }
          >
            {memory.importance >= CORE_IMPORTANCE ? 'Not core' : 'Make core'}
          </Button>
        ) : null}
        <Button
          size="sm"
          icon={memory.status === 'active' ? Archive : ArchiveRestore}
          loading={patch.busy}
          onClick={() =>
            void update(
              { status: memory.status === 'active' ? 'archived' : 'active' },
              memory.status === 'active' ? 'Archived: it no longer uses this' : 'Restored',
            )
          }
        >
          {memory.status === 'active' ? 'Archive' : 'Restore'}
        </Button>
      </div>
      <IconButton
        icon={Trash2}
        label="Delete memory"
        className="text-bad hover:text-bad"
        onClick={async () => {
          const ok = await confirm({
            title: 'Delete this memory?',
            body: 'It is gone for good. To stop the agent using it but keep a record, archive it instead.',
            confirmLabel: 'Delete',
          });
          if (ok && (await remove.run(memory.id))) {
            onDeleted(memory.id);
            toast.success('Memory deleted');
          }
        }}
      />
    </div>
  ) : null;

  return (
    <>
      <Sheet open={open} onClose={onClose} title={title} footer={footer} className="sm:max-w-2xl">
        {editing ? (
          <MemoryForm
            key={memory?.id ?? 'new'}
            formId={formId}
            memory={memory}
            campaign={campaign}
            defaultKind={defaultKind}
            onBusy={setSaving}
            onSaved={(saved) => {
              onChanged(saved);
              toast.success(memory ? 'Memory saved' : 'Memory added');
              if (memory) setEditing(false);
              else onClose();
            }}
          />
        ) : memory ? (
          <MemoryDetail memory={memory} campaignName={campaignName} />
        ) : null}
      </Sheet>
      {dialog}
    </>
  );
}

function MemoryDetail({ memory: m, campaignName }: { memory: Memory; campaignName: (id: string | null) => string }) {
  const meta = KIND_META[m.kind];
  const link = sourceLink(m.source);
  return (
    <article className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="accent" icon={meta.icon}>
          {meta.label}
        </Badge>
        {m.importance >= CORE_IMPORTANCE ? (
          <Badge tone="warn" icon={Star}>
            Core
          </Badge>
        ) : null}
        {m.status === 'archived' ? <Badge icon={Archive}>Archived</Badge> : null}
      </div>
      <Markdown text={m.content} className="text-[0.9375rem] leading-relaxed text-ink" />
      {m.tags.length ? (
        <ul className="flex flex-wrap gap-1.5" aria-label="Tags">
          {m.tags.map((t) => (
            <li key={t} className="rounded-full bg-surface-2 px-2.5 py-0.5 text-sm text-ink-2">
              {t}
            </li>
          ))}
        </ul>
      ) : null}
      <dl className="grid gap-x-6 gap-y-3 border-t border-line pt-4 text-sm sm:grid-cols-2">
        <Fact label="Where it came from">{originOf(m)}</Fact>
        {m.source ? (
          <Fact label="Source">
            {link ? (
              <a
                href={link.href}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="inline-flex max-w-full items-center gap-1 font-medium text-accent hover:underline"
              >
                <span className="truncate">{link.label}</span>
                <ExternalLink className="size-3.5 shrink-0" aria-hidden />
              </a>
            ) : (
              <span className="break-words">{m.source}</span>
            )}
          </Fact>
        ) : null}
        <Fact label="Applies to">{campaignName(m.campaignId)}</Fact>
        <Fact label="Weight">{importanceText(m.importance)}</Fact>
        <Fact label="Used">{m.uses ? plural(m.uses, 'time') : 'Not yet'}</Fact>
        <Fact label="Saved">{formatDateTime(m.createdAt)}</Fact>
        {m.updatedAt !== m.createdAt ? <Fact label="Last changed">{formatDateTime(m.updatedAt)}</Fact> : null}
      </dl>
    </article>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-ink-3">{label}</dt>
      <dd className="min-w-0 text-ink">{children}</dd>
    </div>
  );
}
