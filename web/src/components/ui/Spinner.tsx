import { LoaderCircle } from 'lucide-react';
import { cx } from '../../lib/cx';

/** Inline busy indicator for buttons and actions (page loads use skeletons instead). */
export function Spinner({ className, label }: { className?: string; label?: string }) {
  return (
    <LoaderCircle
      className={cx('size-4 shrink-0 animate-spin', className)}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? 'status' : undefined}
    />
  );
}
