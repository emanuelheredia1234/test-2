import { NavLink, useLocation } from 'react-router-dom';
import { useUnreadChat } from '../../lib/badges';
import { cx } from '../../lib/cx';
import { useLive } from '../../lib/live';
import { isActive, TAB_ITEMS, type NavItem } from './nav';

/** Phone navigation: five 44 px+ tabs above the home indicator. */
export function TabBar() {
  const { pathname } = useLocation();
  const openHelp = useLive((s) => s.agent?.openHelp ?? 0);
  const driving = useLive((s) => s.browser?.control === 'human');
  const unread = useUnreadChat();

  const badge = (item: NavItem): { text: string; label: string } | null => {
    if (item.to === '/' && openHelp > 0) return { text: String(openHelp), label: `${openHelp} waiting for you` };
    if (item.to === '/chat' && unread > 0) return { text: String(unread), label: `${unread} unread` };
    if (item.to === '/live' && driving) return { text: '', label: 'you are driving' };
    return null;
  };

  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface/95 pb-safe backdrop-blur supports-[backdrop-filter]:bg-surface/85 lg:hidden"
    >
      <ul className="mx-auto flex max-w-xl pl-safe pr-safe">
        {TAB_ITEMS.map((item) => {
          const active = isActive(item, pathname);
          const b = badge(item);
          const Icon = item.icon;
          return (
            <li key={item.to} className="flex-1">
              <NavLink
                to={item.to}
                aria-current={active ? 'page' : undefined}
                aria-label={b ? `${item.label}, ${b.label}` : item.label}
                className={cx(
                  'flex min-h-14 flex-col items-center justify-center gap-0.5 text-[0.6875rem] font-medium transition-colors',
                  active ? 'text-accent' : 'text-ink-3 hover:text-ink',
                )}
              >
                <span className="relative">
                  <Icon className="size-6" aria-hidden strokeWidth={active ? 2.25 : 1.75} />
                  {b ? (
                    <span
                      aria-hidden
                      className={cx(
                        'absolute rounded-full ring-2 ring-surface',
                        b.text
                          ? '-right-2 -top-1 grid min-w-4 place-items-center px-1 text-[0.625rem] font-bold leading-4'
                          : '-right-0.5 -top-0.5 size-2.5',
                        item.to === '/' ? 'bg-warn-fill text-[#1c1a17]' : 'bg-accent text-accent-ink',
                      )}
                    >
                      {b.text}
                    </span>
                  ) : null}
                </span>
                {item.label}
              </NavLink>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
