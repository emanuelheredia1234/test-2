import { Suspense, useEffect } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { useAppState } from '../../lib/appState';
import { cx } from '../../lib/cx';
import { Sidebar } from './Sidebar';
import { TabBar } from './TabBar';
import { titleFor } from './nav';
import { TopBar } from './TopBar';
import { LoadingRegion, Skeleton } from '../ui/Skeleton';

/** Signed-in layout: sidebar (≥ 1024 px) or top bar + bottom tabs (phones/tablets). */
export function AppShell() {
  const { state } = useAppState();
  const { pathname } = useLocation();

  useEffect(() => {
    document.title = `${titleFor(pathname)} · ${state.appName}`;
  }, [pathname, state.appName]);

  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [pathname]);

  return (
    <div className="min-h-dvh">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-control focus:bg-surface focus:px-4 focus:py-2 focus:shadow-pop"
      >
        Skip to content
      </a>
      <Sidebar appName={state.appName} />
      <div className="lg:pl-64">
        <TopBar />
        <main
          id="main"
          tabIndex={-1}
          className={cx(
            'mx-auto w-full max-w-6xl pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pt-4 outline-none sm:px-6 lg:px-10 lg:pt-8',
            // Chat pins its composer to the bottom edge, so it supplies its own bottom spacing.
            pathname === '/chat'
              ? 'pb-[calc(3.5rem+1px+env(safe-area-inset-bottom))] lg:pb-0'
              : 'pb-[calc(5.5rem+env(safe-area-inset-bottom))] lg:pb-12',
          )}
        >
          <Suspense fallback={<RouteFallback />}>
            <Outlet />
          </Suspense>
        </main>
      </div>
      <TabBar />
    </div>
  );
}

/** Shown while a screen's code loads on first visit. */
function RouteFallback() {
  return (
    <LoadingRegion label="Loading">
      <div className="flex flex-col gap-4">
        <Skeleton className="h-7 w-40" />
        <Skeleton className="h-32 w-full rounded-card" />
        <Skeleton className="h-20 w-full rounded-card" />
      </div>
    </LoadingRegion>
  );
}
