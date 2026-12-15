import { LogOut } from 'lucide-react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { phaseView } from '../../lib/agentView';
import { useUnreadChat } from '../../lib/badges';
import { cx } from '../../lib/cx';
import { useLive } from '../../lib/live';
import { useSession } from '../../lib/session';
import { PhaseDot } from '../agent/PhaseDot';
import { BrandMark } from './BrandMark';
import { CampaignSelect } from './CampaignSelect';
import { isActive, SIDEBAR_ITEMS } from './nav';
import { ThemeToggle } from './ThemeToggle';

/** Wide-screen navigation with the agent's status always in view. */
export function Sidebar({ appName }: { appName: string }) {
  const { pathname } = useLocation();
  const agent = useLive((s) => s.agent);
  const driving = useLive((s) => s.browser?.control === 'human');
  const unread = useUnreadChat();
  const { signOut } = useSession();
  const view = phaseView(agent?.phase);
  const openHelp = agent?.openHelp ?? 0;

  return (
    <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 flex-col border-r border-line bg-surface lg:flex">
      <Link to="/" className="flex items-center gap-2.5 px-5 pb-4 pt-5">
        <BrandMark className="size-8" />
        <span className="text-lg font-semibold tracking-tight">{appName}</span>
      </Link>

      <Link
        to="/"
        className="mx-3 mb-3 flex flex-col gap-1 rounded-card border border-line bg-canvas px-3.5 py-3 hover:border-line-strong"
      >
        <span className="flex items-center gap-2 text-sm font-semibold text-ink">
          <PhaseDot phase={agent?.phase} />
          {view.label}
        </span>
        {agent?.detail ? <span className="line-clamp-2 text-xs text-ink-3">{agent.detail}</span> : null}
      </Link>

      <nav aria-label="Main" className="flex-1 overflow-y-auto px-3">
        <ul className="flex flex-col gap-0.5">
          {SIDEBAR_ITEMS.map((item) => {
            const active = isActive(item, pathname);
            const Icon = item.icon;
            const count = item.to === '/' ? openHelp : item.to === '/chat' ? unread : 0;
            return (
              <li key={item.to}>
                <NavLink
                  to={item.to}
                  aria-current={active ? 'page' : undefined}
                  className={cx(
                    'flex min-h-10 items-center gap-3 rounded-control px-3 text-[0.9375rem] font-medium transition-colors',
                    active ? 'bg-accent-soft text-accent' : 'text-ink-2 hover:bg-surface-2 hover:text-ink',
                  )}
                >
                  <Icon className="size-5" aria-hidden />
                  <span className="flex-1">{item.label}</span>
                  {count > 0 ? (
                    <span
                      className={cx(
                        'rounded-full px-2 py-0.5 text-xs font-bold',
                        item.to === '/' ? 'bg-warn-fill text-[#1c1a17]' : 'bg-accent text-accent-ink',
                      )}
                    >
                      {count}
                      <span className="sr-only">{item.to === '/' ? ' waiting for you' : ' unread'}</span>
                    </span>
                  ) : null}
                  {item.to === '/live' && driving ? (
                    <span className="rounded-full bg-warn-soft px-2 py-0.5 text-xs font-semibold text-warn">You drive</span>
                  ) : null}
                </NavLink>
              </li>
            );
          })}
        </ul>
      </nav>

      <div className="flex flex-col gap-3 border-t border-line px-4 py-4">
        <CampaignSelect />
        <ThemeToggle className="w-full" />
        <button
          type="button"
          onClick={() => void signOut()}
          className="flex min-h-10 items-center gap-2 rounded-control px-2 text-sm text-ink-2 hover:bg-surface-2 hover:text-ink"
        >
          <LogOut className="size-4" aria-hidden />
          Sign out
        </button>
      </div>
    </aside>
  );
}
