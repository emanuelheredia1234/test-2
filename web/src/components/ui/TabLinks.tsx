import type { LucideIcon } from 'lucide-react';
import { NavLink } from 'react-router-dom';
import { cx } from '../../lib/cx';

export interface TabLink {
  to: string;
  label: string;
  icon?: LucideIcon;
  /** Small count shown after the label (hidden when 0 or undefined). */
  count?: number;
  /** Match only the exact path (for the index tab). */
  end?: boolean;
}

/**
 * Segmented navigation between a screen's sub-pages (real links, so each view has its own URL and the back
 * button works). Looks like the kit's Segmented control; fills the width on phones.
 */
export function TabLinks({ tabs, label, className }: { tabs: readonly TabLink[]; label: string; className?: string }) {
  return (
    <nav aria-label={label} className={cx('flex rounded-control bg-surface-2 p-1', className)}>
      {tabs.map((t) => {
        const Icon = t.icon;
        return (
          <NavLink
            key={t.to}
            to={t.to}
            end={t.end}
            className={({ isActive }) =>
              cx(
                'inline-flex min-h-9 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[0.55rem] px-2 text-sm font-medium transition-colors pointer-coarse:min-h-11',
                isActive ? 'bg-surface text-ink shadow-card' : 'text-ink-2 hover:text-ink',
              )
            }
          >
            {Icon ? <Icon className="size-4 shrink-0 max-sm:hidden" aria-hidden /> : null}
            <span className="truncate">{t.label}</span>
            {t.count ? (
              <span className="rounded-full bg-surface-3 px-1.5 text-xs font-semibold text-ink-2 tabular-nums">{t.count}</span>
            ) : null}
          </NavLink>
        );
      })}
    </nav>
  );
}
