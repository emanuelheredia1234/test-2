import { useCallback, useRef, useState, type ReactNode } from 'react';
import { Button } from './Button';
import { Sheet } from './Sheet';

export interface ConfirmOptions {
  title: string;
  body: ReactNode;
  /** Label of the confirming button, a verb: "Delete", "Sign out of all sites". */
  confirmLabel: string;
  cancelLabel?: string;
  /** Destructive actions get the danger button. Default true. */
  danger?: boolean;
}

/**
 * "Are you sure?" for destructive actions, on the kit's Sheet (bottom sheet on phones). Use `useConfirm` and
 * render its `dialog` once; `confirm(options)` resolves true only when the owner confirms.
 */
export function useConfirm(): { confirm: (options: ConfirmOptions) => Promise<boolean>; dialog: ReactNode } {
  const [options, setOptions] = useState<ConfirmOptions | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const settle = useCallback((ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setOptions(null);
  }, []);

  const confirm = useCallback((next: ConfirmOptions) => {
    resolver.current?.(false);
    setOptions(next);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const dialog = (
    <Sheet
      open={options !== null}
      onClose={() => settle(false)}
      title={options?.title ?? ''}
      footer={
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="ghost" onClick={() => settle(false)}>
            {options?.cancelLabel ?? 'Cancel'}
          </Button>
          <Button variant={options?.danger === false ? 'primary' : 'danger'} onClick={() => settle(true)} autoFocus>
            {options?.confirmLabel}
          </Button>
        </div>
      }
    >
      <div className="text-ink-2">{options?.body}</div>
    </Sheet>
  );

  return { confirm, dialog };
}
