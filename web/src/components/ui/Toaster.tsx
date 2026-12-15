import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { cx } from '../../lib/cx';
import { dismissToast, useToasts } from '../../lib/toast';

const ICONS = { info: Info, success: CircleCheck, error: CircleAlert } as const;

/** Toast stack, above the bottom tab bar on phones; announced politely (errors assertively). */
export function Toaster() {
  const toasts = useToasts();
  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-50 flex flex-col items-center gap-2 px-3 lg:bottom-6 lg:left-auto lg:right-6 lg:items-end"
      aria-live="polite"
      role="region"
      aria-label="Notifications"
    >
      {toasts.map((t) => {
        const Icon = ICONS[t.tone];
        return (
          <div
            key={t.id}
            role={t.tone === 'error' ? 'alert' : 'status'}
            className="pointer-events-auto flex w-full max-w-md animate-rise items-start gap-3 rounded-card border border-line bg-surface py-2.5 pl-4 pr-1.5 text-sm text-ink shadow-pop"
          >
            <Icon
              className={cx('mt-0.5 size-5 shrink-0', t.tone === 'error' ? 'text-bad' : t.tone === 'success' ? 'text-good' : 'text-info')}
              aria-hidden
            />
            <p className="min-w-0 flex-1 py-0.5">{t.message}</p>
            {t.action ? (
              <button
                type="button"
                className="min-h-9 shrink-0 rounded-control px-2 font-semibold text-accent hover:bg-surface-2 pointer-coarse:min-h-11"
                onClick={() => {
                  t.action?.run();
                  dismissToast(t.id);
                }}
              >
                {t.action.label}
              </button>
            ) : null}
            <button
              type="button"
              aria-label="Dismiss"
              className="grid size-9 shrink-0 place-items-center rounded-control text-ink-3 hover:bg-surface-2 hover:text-ink pointer-coarse:size-11"
              onClick={() => dismissToast(t.id)}
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
        );
      })}
    </div>
  );
}
