import { MessagesSquare } from 'lucide-react';

const SUGGESTIONS = [
  'What are you working on right now?',
  'What has worked best so far?',
  'Spend more time on the channel that brings leads.',
] as const;

/** First-visit state: what the chat is for, plus a few starters that fill the composer. */
export function ChatEmpty({ onPick }: { onPick: (text: string) => void }) {
  return (
    <div className="flex flex-col items-center gap-3 px-2 py-10 text-center">
      <span className="grid size-12 place-items-center rounded-full bg-accent-soft text-accent">
        <MessagesSquare className="size-6" aria-hidden />
      </span>
      <div>
        <p className="font-semibold text-ink">Talk to your agent</p>
        <p className="mx-auto mt-1 max-w-sm text-sm text-ink-3">
          Ask what it is doing, give it direction or share something it should know. It reads new messages between
          steps and answers here.
        </p>
      </div>
      <ul className="mt-2 flex w-full max-w-md flex-col gap-2" aria-label="Suggestions">
        {SUGGESTIONS.map((s) => (
          <li key={s}>
            <button
              type="button"
              onClick={() => onPick(s)}
              className="min-h-11 w-full rounded-control border border-line bg-surface px-4 py-2 text-left text-sm text-ink-2 transition-colors hover:border-line-strong hover:text-ink"
            >
              {s}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
