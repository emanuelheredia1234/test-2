import { useState, type FormEvent } from 'react';
import { MEMORY_KINDS, type Campaign, type Memory, type MemoryKind } from '../../../../shared/types';
import type { MemoryInput } from '../../../../shared/api';
import { api, errorMessage } from '../../lib/api';
import { Field, Select, TextArea, TextInput } from '../ui/Field';
import { Markdown } from '../ui/Markdown';
import { Segmented } from '../ui/Segmented';
import { KIND_META, parseTags } from './logic';

interface Draft {
  kind: MemoryKind;
  title: string;
  content: string;
  source: string;
  tags: string;
  importance: string;
  scope: string;
}

const IMPORTANCE = [
  { value: '1', label: '1' },
  { value: '2', label: '2' },
  { value: '3', label: '3' },
  { value: '4', label: '4' },
  { value: '5', label: '5' },
] as const;

/**
 * Add or edit a memory. Submitted from the sheet footer through `formId`. Calls `onSaved` with the stored memory.
 */
export function MemoryForm({
  formId,
  memory,
  campaign,
  defaultKind = 'fact',
  onSaved,
  onBusy,
}: {
  formId: string;
  /** null = a new memory. */
  memory: Memory | null;
  campaign: Campaign | null;
  defaultKind?: MemoryKind;
  onSaved: (memory: Memory) => void;
  onBusy: (busy: boolean) => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => ({
    kind: memory?.kind ?? defaultKind,
    title: memory?.title ?? '',
    content: memory?.content ?? '',
    source: memory?.source ?? '',
    tags: memory?.tags.join(', ') ?? '',
    importance: String(memory?.importance ?? 3),
    scope: memory ? (memory.campaignId ?? '') : (campaign?.id ?? ''),
  }));
  const [view, setView] = useState<'write' | 'preview'>('write');
  const [errors, setErrors] = useState<{ title?: string; content?: string; form?: string }>({});

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    if (key === 'title' || key === 'content') setErrors((e) => ({ ...e, [key]: undefined }));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const found: typeof errors = {};
    if (!draft.title.trim()) found.title = 'Give it a short title.';
    else if (draft.title.trim().length > 200) found.title = 'Keep the title under 200 characters.';
    if (!draft.content.trim()) found.content = 'Write what it should remember.';
    else if (draft.content.length > 50_000) found.content = 'That is too long (at most 50,000 characters).';
    setErrors(found);
    if (Object.keys(found).length) {
      if (found.content) setView('write');
      return;
    }
    const body: MemoryInput = {
      kind: draft.kind,
      title: draft.title.trim(),
      content: draft.content.trim(),
      source: draft.source.trim() || null,
      tags: parseTags(draft.tags),
      importance: Number(draft.importance),
      campaignId: draft.scope || null,
    };
    onBusy(true);
    try {
      onSaved(memory ? await api.memories.update(memory.id, body) : await api.memories.create(body));
    } catch (err) {
      setErrors({ form: errorMessage(err) });
    } finally {
      onBusy(false);
    }
  };

  return (
    <form id={formId} onSubmit={submit} noValidate className="flex flex-col gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Kind" hint={KIND_META[draft.kind].body}>
          {(p) => (
            <Select {...p} value={draft.kind} onChange={(e) => set('kind', e.target.value as MemoryKind)}>
              {MEMORY_KINDS.map((k) => (
                <option key={k} value={k}>
                  {KIND_META[k].label}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Applies to">
          {(p) => (
            <Select {...p} value={draft.scope} onChange={(e) => set('scope', e.target.value)}>
              <option value="">Every product</option>
              {campaign ? <option value={campaign.id}>{campaign.name} only</option> : null}
              {memory?.campaignId && memory.campaignId !== campaign?.id ? <option value={memory.campaignId}>Its current product only</option> : null}
            </Select>
          )}
        </Field>
      </div>
      <Field label="Title" error={errors.title}>
        {(p) => <TextInput {...p} maxLength={200} value={draft.title} onChange={(e) => set('title', e.target.value)} />}
      </Field>
      <div className="flex flex-col gap-2">
        <div className="flex items-end justify-between gap-2">
          <label htmlFor={`${formId}-content`} className="text-sm font-medium text-ink">
            What it should remember
          </label>
          <Segmented
            label="Content view"
            value={view}
            options={[
              { value: 'write', label: 'Write' },
              { value: 'preview', label: 'Preview' },
            ]}
            onChange={setView}
          />
        </div>
        {view === 'write' ? (
          <TextArea
            id={`${formId}-content`}
            rows={8}
            value={draft.content}
            aria-invalid={errors.content ? true : undefined}
            aria-describedby={errors.content ? `${formId}-content-error` : `${formId}-content-hint`}
            onChange={(e) => set('content', e.target.value)}
          />
        ) : (
          <div className="min-h-40 rounded-control border border-line p-3.5">
            {draft.content.trim() ? <Markdown text={draft.content} className="text-[0.9375rem]" /> : <p className="text-sm text-ink-3">Nothing to preview yet.</p>}
          </div>
        )}
        {errors.content ? (
          <p id={`${formId}-content-error`} role="alert" className="text-sm text-bad">
            {errors.content}
          </p>
        ) : null}
        <p id={`${formId}-content-hint`} className="text-sm text-ink-3">
          Be specific and practical. Markdown works: lists, **bold**, links.
        </p>
      </div>
      <Field label="Source" optional hint="A link, a book title, or “own experience”.">
        {(p) => <TextInput {...p} maxLength={500} value={draft.source} onChange={(e) => set('source', e.target.value)} />}
      </Field>
      <Field label="Tags" optional hint="Separated by commas, e.g. reddit, pricing">
        {(p) => <TextInput {...p} autoCapitalize="off" value={draft.tags} onChange={(e) => set('tags', e.target.value)} />}
      </Field>
      <div className="flex flex-col gap-1.5">
        <p className="text-sm font-medium text-ink">Importance</p>
        <Segmented
          label="Importance, 1 to 5"
          value={draft.importance as (typeof IMPORTANCE)[number]['value']}
          options={IMPORTANCE}
          onChange={(v) => set('importance', v)}
          className="w-full"
        />
        <p className="text-sm text-ink-3">Higher comes first when it recalls what it knows. 5 marks a core principle.</p>
      </div>
      {errors.form ? (
        <p role="alert" className="text-sm text-bad">
          {errors.form}
        </p>
      ) : null}
    </form>
  );
}
