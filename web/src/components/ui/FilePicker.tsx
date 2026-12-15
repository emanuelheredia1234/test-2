import { FileText, Upload, X } from 'lucide-react';
import { useId, useRef, useState, type DragEvent } from 'react';
import { cx } from '../../lib/cx';
import { formatBytes } from '../../lib/format';

export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const DOCUMENT_ACCEPT = '.pdf,.docx,.txt,.md,.markdown,.csv,.html,.htm,.json,.rtf,.png,.jpg,.jpeg,.webp';

/** Multi-file picker with drag-and-drop and the server's limits (10 files, 25 MB each) checked up front. */
export function FilePicker({
  files,
  onChange,
  label = 'Add files',
  hint,
  accept = DOCUMENT_ACCEPT,
}: {
  files: readonly File[];
  onChange: (files: File[]) => void;
  label?: string;
  hint?: string;
  accept?: string;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const add = (incoming: FileList | null) => {
    if (!incoming?.length) return;
    const next = [...files];
    const problems: string[] = [];
    for (const f of Array.from(incoming)) {
      if (f.size > MAX_FILE_BYTES) problems.push(`${f.name} is larger than 25 MB`);
      else if (!next.some((x) => x.name === f.name && x.size === f.size)) next.push(f);
    }
    if (next.length > MAX_FILES) problems.push(`Up to ${MAX_FILES} files at a time`);
    setError(problems.length ? `${problems.join('. ')}.` : null);
    onChange(next.slice(0, MAX_FILES));
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    add(e.dataTransfer.files);
  };

  return (
    <div className="flex flex-col gap-2">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cx(
          'flex flex-col items-center gap-1 rounded-card border border-dashed px-4 py-5 text-center transition-colors',
          dragging ? 'border-accent bg-accent-soft' : 'border-field bg-surface',
        )}
      >
        <input
          ref={input}
          id={id}
          type="file"
          multiple
          accept={accept}
          className="sr-only"
          onChange={(e) => {
            add(e.target.files);
            e.target.value = '';
          }}
        />
        <label
          htmlFor={id}
          className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-control border border-line-strong bg-surface px-4 font-medium hover:bg-surface-2"
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              input.current?.click();
            }
          }}
          tabIndex={0}
          role="button"
        >
          <Upload className="size-4" aria-hidden />
          {label}
        </label>
        <p className="text-sm text-ink-3">{hint ?? 'or drop them here · PDF, Word, text, images · up to 25 MB each'}</p>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-bad">
          {error}
        </p>
      ) : null}
      {files.length ? (
        <ul className="flex flex-col gap-1.5" aria-label="Selected files">
          {files.map((f, i) => (
            <li key={`${f.name}-${f.size}`} className="flex items-center gap-3 rounded-control bg-surface-2 py-1 pl-3 pr-1">
              <FileText className="size-4 shrink-0 text-ink-3" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-sm">{f.name}</span>
              <span className="shrink-0 text-xs text-ink-3">{formatBytes(f.size)}</span>
              <button
                type="button"
                aria-label={`Remove ${f.name}`}
                onClick={() => onChange(files.filter((_, j) => j !== i))}
                className="grid size-9 place-items-center rounded-control text-ink-3 hover:bg-surface-3 hover:text-ink pointer-coarse:size-11"
              >
                <X className="size-4" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
