import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from '../../lib/cx';

export function Card({ className, children, ...rest }: HTMLAttributes<HTMLElement> & { children?: ReactNode }) {
  return (
    <section className={cx('rounded-card border border-line bg-surface shadow-card', className)} {...rest}>
      {children}
    </section>
  );
}

/** Section heading row inside or above a card: title, optional count/subtitle and a trailing action. */
export function SectionTitle({
  title,
  id,
  count,
  subtitle,
  action,
  className,
}: {
  title: string;
  id?: string;
  count?: number;
  subtitle?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx('flex min-h-11 items-center justify-between gap-3', className)}>
      <div className="min-w-0">
        <h2 id={id} className="flex items-center gap-2 text-[0.9375rem] font-semibold text-ink">
          {title}
          {count !== undefined && count > 0 ? (
            <span className="rounded-full bg-surface-3 px-2 py-0.5 text-xs font-semibold text-ink-2">{count}</span>
          ) : null}
        </h2>
        {subtitle ? <p className="text-sm text-ink-3">{subtitle}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
