import { CircleAlert, RotateCw, Trash2 } from 'lucide-react';
import { cx } from '../../lib/cx';
import { formatDateTime, formatTime } from '../../lib/format';
import { Markdown } from '../ui/Markdown';
import type { ChatItem } from './useChat';

/** One chat message: the agent's replies as sanitised markdown, the owner's as plain text. */
export function MessageBubble({
  message,
  onRetry,
  onDiscard,
}: {
  message: ChatItem;
  onRetry: (m: ChatItem) => void;
  onDiscard: (id: string) => void;
}) {
  const mine = message.role === 'owner';
  return (
    <li className={cx('flex flex-col gap-1', mine ? 'items-end' : 'items-start')}>
      <span className="sr-only">{mine ? 'You said:' : 'Agent said:'}</span>
      <div
        className={cx(
          'max-w-[min(85%,40rem)] rounded-[1.1rem] px-4 py-2.5 text-[0.9375rem] leading-relaxed',
          mine
            ? 'whitespace-pre-wrap break-words rounded-br-md bg-accent text-accent-ink'
            : 'rounded-bl-md border border-line bg-surface text-ink shadow-card',
          message.pending === 'sending' && 'opacity-70',
        )}
      >
        {mine ? message.content : <Markdown text={message.content} />}
      </div>
      {message.pending === 'failed' ? (
        <div className="flex items-center gap-1 text-xs text-bad" role="alert">
          <CircleAlert className="size-3.5" aria-hidden />
          Not sent
          <button
            type="button"
            onClick={() => onRetry(message)}
            className="ml-1 inline-flex min-h-9 items-center gap-1 rounded-control px-2 font-semibold text-accent hover:bg-surface-2 pointer-coarse:min-h-11"
          >
            <RotateCw className="size-3.5" aria-hidden />
            Retry
          </button>
          <button
            type="button"
            onClick={() => onDiscard(message.id)}
            aria-label="Delete this unsent message"
            className="inline-flex min-h-9 min-w-9 items-center justify-center rounded-control text-ink-3 hover:bg-surface-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          >
            <Trash2 className="size-3.5" aria-hidden />
          </button>
        </div>
      ) : (
        <time dateTime={message.createdAt} title={formatDateTime(message.createdAt)} className="px-1 text-xs text-ink-3">
          {message.pending === 'sending' ? 'Sending…' : formatTime(message.createdAt)}
        </time>
      )}
    </li>
  );
}
