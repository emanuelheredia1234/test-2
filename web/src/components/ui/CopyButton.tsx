import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { cx } from '../../lib/cx';
import { toast } from '../../lib/toast';

/** Writes text to the clipboard; falls back to a hidden textarea where the async API is unavailable. */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // permission denied or insecure context: fall through
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand('copy');
  area.remove();
  if (!ok) throw new Error('Copying is blocked in this browser. Select the text and copy it by hand.');
}

/**
 * Copy-to-clipboard button: icon + optional word, confirms with a check for two seconds (announced politely).
 * `label` is the accessible name, e.g. "Copy short link".
 */
export function CopyButton({
  text,
  label,
  showLabel = false,
  className,
}: {
  text: string;
  label: string;
  showLabel?: boolean;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  const Icon = copied ? Check : Copy;
  return (
    <button
      type="button"
      aria-label={showLabel ? undefined : label}
      title={label}
      onClick={() => {
        copyText(text).then(
          () => {
            setCopied(true);
            if (timer.current) clearTimeout(timer.current);
            timer.current = setTimeout(() => setCopied(false), 2000);
          },
          (err: unknown) => toast.error(err),
        );
      }}
      className={cx(
        'inline-flex min-h-9 shrink-0 items-center justify-center gap-1.5 rounded-control text-sm font-medium transition-colors pointer-coarse:min-h-11',
        showLabel ? 'border border-line-strong bg-surface px-3 text-ink hover:bg-surface-2' : 'min-w-9 text-ink-2 hover:bg-surface-2 hover:text-ink pointer-coarse:min-w-11',
        copied && 'text-good',
        className,
      )}
    >
      <Icon className="size-4" aria-hidden />
      {showLabel ? <span>{copied ? 'Copied' : 'Copy'}</span> : null}
      <span className="sr-only" aria-live="polite">
        {copied ? 'Copied' : ''}
      </span>
    </button>
  );
}
