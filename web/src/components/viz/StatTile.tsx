import { Minus, TrendingDown, TrendingUp } from 'lucide-react';
import { useState } from 'react';
import { cx } from '../../lib/cx';
import type { Delta } from '../../lib/format';
import { Sparkline, type SparkPoint } from './Sparkline';

/**
 * Stat tile (dataviz contract): sentence-case label · semibold auto-compact value · signed delta against a
 * named period, coloured by direction × whether up is good, always with an arrow icon · optional sparkline.
 */
export function StatTile({
  label,
  value,
  delta,
  period,
  upIsGood = true,
  trend,
  format,
  className,
}: {
  label: string;
  value: string;
  delta?: Delta;
  /** e.g. "vs previous 7 days" */
  period: string;
  upIsGood?: boolean;
  trend?: readonly SparkPoint[];
  format: (v: number) => string;
  className?: string;
}) {
  const [focused, setFocused] = useState<SparkPoint | null>(null);
  const good =
    delta?.direction === 'new' || (delta?.direction === 'up' && upIsGood) || (delta?.direction === 'down' && !upIsGood);
  const bad = (delta?.direction === 'down' && upIsGood) || (delta?.direction === 'up' && !upIsGood);
  const DeltaIcon = delta?.direction === 'down' ? TrendingDown : delta?.direction === 'flat' ? Minus : TrendingUp;
  return (
    <div className={cx('flex min-w-0 flex-col gap-1 rounded-card border border-line bg-surface p-3.5 shadow-card', className)}>
      <p className="truncate text-sm text-ink-2">{label}</p>
      <p className="text-[1.625rem] font-semibold leading-tight tracking-tight text-ink">
        {focused ? format(focused.value) : value}
      </p>
      <p className="flex min-h-5 flex-wrap items-center gap-x-1 text-xs" aria-live="off">
        {focused ? (
          <span className="text-ink-3">{focused.label}</span>
        ) : delta ? (
          <>
            <span className={cx('inline-flex items-center gap-0.5 font-semibold', good ? 'text-good' : bad ? 'text-bad' : 'text-ink-3')}>
              <DeltaIcon className="size-3.5" aria-hidden />
              {delta.label}
            </span>
            <span className="text-ink-3">{period}</span>
          </>
        ) : (
          <span className="text-ink-3">{period}</span>
        )}
      </p>
      {trend && trend.length > 1 ? (
        <div className="mt-1">
          <Sparkline points={trend} name={label} format={format} onFocusPoint={setFocused} />
        </div>
      ) : null}
    </div>
  );
}
