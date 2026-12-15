import { Code2, Eye, Save } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { LandingPage, LandingPageDetail } from '../../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { formatBytes } from '../../lib/format';
import { useAsyncAction, useResource } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { Button } from '../ui/Button';
import { useConfirm } from '../ui/ConfirmDialog';
import { controlClass, Field, TextInput } from '../ui/Field';
import { Segmented } from '../ui/Segmented';
import { Sheet } from '../ui/Sheet';
import { Skeleton } from '../ui/Skeleton';
import { PageFrame } from './PagePreview';
import { MAX_PAGE_BYTES, utf8Bytes } from './resultsLogic';

function EditorBody({ detail, onSaved, onDirty }: { detail: LandingPageDetail; onSaved: (p: LandingPageDetail) => void; onDirty: (d: boolean) => void }) {
  const [title, setTitle] = useState(detail.title);
  const [html, setHtml] = useState(detail.html);
  const [view, setView] = useState<'code' | 'preview'>('code');
  const bytes = utf8Bytes(html);
  const titleError = !title.trim() ? 'Give the page a title.' : title.length > 200 ? 'Keep the title under 200 characters.' : null;
  const htmlError = !html.trim() ? 'The page needs some HTML.' : bytes > MAX_PAGE_BYTES ? 'The page must be at most 400 KB of HTML.' : null;
  const dirty = title !== detail.title || html !== detail.html;

  useEffect(() => onDirty(dirty), [dirty, onDirty]);

  const save = useAsyncAction(
    async () => {
      const saved = await api.pages.update(detail.id, { title: title.trim(), html });
      onSaved(saved);
      toast.success(saved.status === 'published' ? 'Saved. The live page is updated.' : 'Saved');
    },
    { errorPrefix: 'The page was not saved' },
  );

  return (
    <form
      id="page-editor"
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!titleError && !htmlError && dirty) void save.run();
      }}
    >
      <Field label="Title" error={titleError}>
        {(p) => <TextInput {...p} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />}
      </Field>
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span id="html-label" className="text-sm font-medium text-ink">
            HTML
          </span>
          <Segmented
            label="Editor view"
            value={view}
            onChange={setView}
            options={[
              { value: 'code', label: 'Code', icon: Code2 },
              { value: 'preview', label: 'Preview', icon: Eye },
            ]}
          />
        </div>
        {view === 'code' ? (
          <textarea
            aria-labelledby="html-label"
            aria-describedby="html-hint"
            aria-invalid={htmlError ? true : undefined}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            wrap="off"
            value={html}
            onChange={(e) => setHtml(e.target.value)}
            className={`${controlClass} h-[45dvh] min-h-64 resize-y py-2.5 font-mono text-[0.8125rem] leading-relaxed`}
          />
        ) : (
          <PageFrame html={html} title="Preview of your edits" height={420} />
        )}
        <p id="html-hint" className={htmlError ? 'text-sm text-bad' : 'text-sm text-ink-3'} role={htmlError ? 'alert' : undefined}>
          {htmlError ?? `${formatBytes(bytes)} of 400 KB. ${detail.status === 'published' ? 'Saving updates the live page at once.' : 'Visitors see it once you publish.'}`}
        </p>
      </div>
      <div className="flex justify-end">
        <Button type="submit" variant="primary" icon={Save} loading={save.busy} disabled={!dirty || !!titleError || !!htmlError}>
          Save page
        </Button>
      </div>
    </form>
  );
}

/** Edit a landing page's title and HTML; asks before throwing away unsaved edits. */
export function PageEditorSheet({ page, onClose, onSaved }: { page: LandingPage | null; onClose: () => void; onSaved: (p: LandingPageDetail) => void }) {
  const detail = useResource(page ? `page:${page.id}:${page.updatedAt}` : null, (signal) => api.pages.get(page?.id ?? '', signal));
  const [dirty, setDirty] = useState(false);
  const { confirm, dialog } = useConfirm();

  const close = async () => {
    if (dirty) {
      const ok = await confirm({ title: 'Discard your changes?', body: 'Your edits to this page have not been saved.', confirmLabel: 'Discard' });
      if (!ok) return;
    }
    setDirty(false);
    onClose();
  };

  return (
    <>
      <Sheet open={!!page} onClose={() => void close()} title={page ? `Edit: ${page.title}` : 'Edit page'} className="sm:max-w-3xl!">
        {detail.data ? (
          <EditorBody
            key={detail.data.id + detail.data.updatedAt}
            detail={detail.data}
            onDirty={setDirty}
            onSaved={(p) => {
              detail.mutate(p);
              setDirty(false);
              onSaved(p);
            }}
          />
        ) : detail.error ? (
          <p role="alert" className="text-sm text-bad">
            The page could not load: {errorMessage(detail.error)}{' '}
            <button type="button" className="font-medium underline" onClick={() => void detail.reload()}>
              Try again
            </button>
          </p>
        ) : (
          <div className="flex flex-col gap-4" aria-hidden>
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-80 w-full" />
          </div>
        )}
      </Sheet>
      {dialog}
    </>
  );
}
