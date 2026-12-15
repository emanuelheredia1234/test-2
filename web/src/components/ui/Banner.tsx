import { CircleAlert, CircleCheck, Info, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from '../../lib/cx';
import { TONE_SOFT, TONE_TEXT, type Tone } from './Badge';

const DEFAULT_ICON: Partial<Record<Tone, LucideIcon>> = {
  info: Info,
  good: CircleCheck,
  warn: TriangleAlert,
  bad: CircleAlert,
  accent: Info,
  neutral: Info,
};

/** Inline callout: icon + title + body + actions. `live` announces it to screen readers when it appears. */
export function Banner({
  tone = 'info',
  icon,
  title,
  children,
  actions,
  live,
  className,
}: {
  tone?: Tone;
  icon?: LucideIcon;
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  live?: 'polite' | 'assertive';
  className?: string;
}) {
  const Icon = icon ?? DEFAULT_ICON[tone] ?? Info;
  return (
    <div
      role={live === 'assertive' ? 'alert' : live ? 'status' : undefined}
      aria-live={live}
      className={cx('flex flex-wrap items-start gap-x-3 gap-y-2 rounded-card px-4 py-3', TONE_SOFT[tone], className)}
    >
      <Icon className={cx('mt-0.5 size-5 shrink-0', TONE_TEXT[tone])} aria-hidden />
      <div className="min-w-0 flex-1 basis-48 text-ink">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children ? <div className="text-sm text-ink-2">{children}</div> : null}
      </div>
      {actions ? <div className="flex w-full flex-wrap gap-2 pl-8 sm:w-auto sm:pl-0">{actions}</div> : null}
    </div>
  );
}
