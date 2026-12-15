import { useLocation } from 'react-router-dom';
import { AgentPill } from '../agent/AgentPill';
import { BrandMark } from './BrandMark';
import { titleFor } from './nav';

/** Phone header: page name on the left, the agent's state always visible on the right. */
export function TopBar() {
  const { pathname } = useLocation();
  const title = titleFor(pathname);
  return (
    <header className="sticky top-0 z-30 border-b border-line bg-canvas/95 pt-safe backdrop-blur supports-[backdrop-filter]:bg-canvas/80 lg:hidden">
      <div className="flex h-14 items-center justify-between gap-2 pl-4 pr-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <BrandMark className="size-7 shrink-0" />
          <p className="truncate text-[1.0625rem] font-semibold tracking-tight">{title}</p>
        </div>
        {pathname === '/' ? null : <AgentPill />}
      </div>
    </header>
  );
}
