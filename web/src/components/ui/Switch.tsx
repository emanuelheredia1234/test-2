import { cx } from '../../lib/cx';
import { Spinner } from './Spinner';

/** On/off switch (role="switch"); the visible label is part of the 44 px hit area. */
export function Switch({
  checked,
  onChange,
  label,
  description,
  busy,
  disabled,
  hideLabel,
  className,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  description?: string;
  busy?: boolean;
  disabled?: boolean;
  hideLabel?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={hideLabel ? label : undefined}
      disabled={disabled || busy}
      onClick={() => onChange(!checked)}
      className={cx(
        'group inline-flex min-h-11 items-center gap-3 rounded-control text-left disabled:cursor-not-allowed disabled:opacity-60',
        className,
      )}
    >
      {!hideLabel ? (
        <span className="min-w-0">
          <span className="block text-sm font-semibold text-ink">{label}</span>
          {description ? <span className="block text-xs text-ink-3">{description}</span> : null}
        </span>
      ) : null}
      <span
        aria-hidden
        className={cx(
          'relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition-colors',
          checked ? 'border-accent bg-accent' : 'border-field bg-surface-3',
        )}
      >
        <span
          className={cx(
            'absolute grid size-5 place-items-center rounded-full bg-surface shadow-sm transition-transform',
            checked ? 'translate-x-[1.4rem]' : 'translate-x-[0.2rem]',
          )}
        >
          {busy ? <Spinner className="size-3 text-ink-3" /> : null}
        </span>
      </span>
    </button>
  );
}
