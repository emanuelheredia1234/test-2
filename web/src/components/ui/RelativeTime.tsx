import { formatDateTime, formatRelative } from '../../lib/format';
import { useNow } from '../../lib/hooks';

/** "5 min. ago" that stays fresh, with the exact time on hover and for assistive tech. */
export function RelativeTime({ iso, className }: { iso: string | null | undefined; className?: string }) {
  const now = useNow(30_000);
  if (!iso) return null;
  return (
    <time dateTime={iso} title={formatDateTime(iso)} className={className}>
      {formatRelative(iso, now)}
    </time>
  );
}
