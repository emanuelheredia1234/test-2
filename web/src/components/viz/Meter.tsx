import { CircleAlert, TriangleAlert } from 'lucide-react';
import { cx } from '../../lib/cx';

/**
 * Ratio against a limit (dataviz meter): the fill carries severity (accent → warning → danger) over a lighter
 * track of the accent ramp; warning states add an icon + words so colour never carries meaning alone.
 */
export function Meter({
  label,
  value,
  max,
  valueText,
  warnAt = 0.8,
  className,
}: {
  label: string;
  value: number;
  max: number;
  valueText: string;
  warnAt?: number;
  className?: string;
}) {
  const ratio = max > 0 ? value / max : value > 0 ? 1 : 0;
  const pct = Math.min(100, Math.max(0, ratio * 100));
  const level = ratio >= 1 ? 'over' : ratio >= warnAt ? 'warn' : 'ok';
  return (
    <div className={cx('flex flex-col gap-1.5', className)}>
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="text-ink-2">{label}</span>
        <span className="font-semibold text-ink">{valueText}</span>
      </div>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={Math.min(value, max)}
        aria-valuetext={valueText}
        className="h-2 w-full overflow-hidden rounded-full bg-accent-track"
      >
        <div
          className={cx(
            'h-full rounded-full transition-[width] duration-500',
            level === 'over' ? 'bg-bad' : level === 'warn' ? 'bg-warn-fill' : 'bg-accent',
          )}
          style={{ width: `${pct}%`, minWidth: value > 0 ? '0.5rem' : 0 }}
        />
      </div>
      {level !== 'ok' ? (
        <p className={cx('flex items-center gap-1 text-xs font-medium', level === 'over' ? 'text-bad' : 'text-warn')}>
          {level === 'over' ? <CircleAlert className="size-3.5" aria-hidden /> : <TriangleAlert className="size-3.5" aria-hidden />}
          {level === 'over' ? 'Daily budget reached' : 'Close to the daily budget'}
        </p>
      ) : null}
    </div>
  );
}
