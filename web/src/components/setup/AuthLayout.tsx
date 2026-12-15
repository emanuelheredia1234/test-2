import { ExternalLink } from 'lucide-react';
import type { ReactNode } from 'react';
import { BrandMark } from '../layout/BrandMark';
import { Banner } from '../ui/Banner';

/** True when the dashboard runs inside a frame (e.g. Replit's preview), where the session cookie cannot work. */
export function isFramed(): boolean {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
}

/** "Open in a new tab" call to action shown instead of forms when framed. */
export function FramedNotice() {
  return (
    <Banner
      tone="info"
      icon={ExternalLink}
      title="Open in a new tab to sign in"
      actions={
        <a
          href={window.location.href}
          target="_blank"
          rel="noopener"
          className="inline-flex min-h-11 items-center gap-2 rounded-control bg-accent px-4 font-medium text-accent-ink hover:bg-accent-strong"
        >
          Open in a new tab
          <ExternalLink className="size-4" aria-hidden />
        </a>
      }
    >
      This preview runs inside another page, where browsers do not keep you signed in.
    </Banner>
  );
}

/** Centred single-column frame for sign-in and first-run screens. */
export function AuthLayout({ appName, children, wide }: { appName: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className="flex min-h-dvh flex-col items-center px-4 pb-safe pt-safe">
      <div className={`flex w-full flex-1 flex-col gap-6 py-8 sm:py-14 ${wide ? 'max-w-xl' : 'max-w-md'}`}>
        <div className="flex items-center gap-2.5">
          <BrandMark className="size-9" />
          <span className="text-xl font-semibold tracking-tight">{appName}</span>
        </div>
        <main className="flex flex-col gap-6">{children}</main>
      </div>
    </div>
  );
}
