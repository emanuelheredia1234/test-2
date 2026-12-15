import { X } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { cx } from '../../lib/cx';
import { IconButton } from './Button';

/**
 * Modal built on <dialog> (focus trap, Esc, inert background for free): a bottom sheet on phones, a centred
 * dialog on wider screens.
 */
export function Sheet({
  open,
  onClose,
  title,
  children,
  footer,
  className,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose(); // backdrop click
      }}
      aria-label={title}
      className={cx(
        'm-0 mt-auto max-h-[85dvh] w-full max-w-none overflow-hidden rounded-t-[1.25rem] border border-line bg-surface p-0 text-ink shadow-pop',
        'backdrop:bg-[var(--rm-scrim)] open:animate-rise',
        'sm:m-auto sm:max-w-lg sm:rounded-card',
        className,
      )}
    >
      {open ? (
        <div className="flex max-h-[85dvh] flex-col">
          <div className="flex items-center justify-between gap-2 border-b border-line py-1 pl-5 pr-2">
            <h2 className="font-semibold">{title}</h2>
            <IconButton icon={X} label="Close" onClick={onClose} />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
          {footer ? <div className="border-t border-line px-5 py-3 pb-safe">{footer}</div> : null}
        </div>
      ) : null}
    </dialog>
  );
}
