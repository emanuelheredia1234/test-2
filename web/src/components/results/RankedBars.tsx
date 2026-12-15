import type { ReactNode } from 'react';
import { cx } from '../../lib/cx';

export interface RankedRow {
  key: string;
  label: string;
  /** Secondary words under the label (channel, a second figure…). */
  detail?: ReactNode;
  value: number;
  /** The one number at the end of the bar. */
  valueText: string;
}

/**
 * Meter list (dataviz: ranked horizontal bars, one hue): name and figure on one line, a thin bar on the next,
 * all bars on one scale against the largest. Rows keep the order they are given (already ranked).
 */
export function RankedBars({ rows, label, className }: { rows: readonly RankedRow[]; label: string; className?: string }) {
  const max = Math.max(0, ...rows.map((r) => r.value));
  return (
    <ul aria-label={label} className={cx('flex flex-col gap-3', className)}>
      {rows.map((r) => {
        const pct = max > 0 ? (r.value / max) * 100 : 0;
        return (
          <li key={r.key} className="flex flex-col gap-1">
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span className="min-w-0 truncate text-ink" title={r.label}>
                {r.label}
              </span>
              <span className="shrink-0 font-semibold tabular-nums text-ink">{r.valueText}</span>
            </div>
            <div className="h-2 w-full rounded-full bg-accent-track" aria-hidden>
              <div className="h-full rounded-full bg-accent" style={{ width: `${pct}%`, minWidth: r.value > 0 ? '0.5rem' : 0 }} />
            </div>
            {r.detail ? <div className="text-xs text-ink-3">{r.detail}</div> : null}
          </li>
        );
      })}
    </ul>
  );
}
