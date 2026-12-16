import type { AiSource } from '../../../../shared/types';
import { cx } from '../../lib/cx';

export const AI_SOURCE_OPTIONS: readonly { value: AiSource; title: string; body: string }[] = [
  {
    value: 'replit',
    title: 'Use Replit credits',
    body: "No API key needed. Replit bills the AI usage to your Replit account at the providers' prices.",
  },
  {
    value: 'keys',
    title: 'Use my own API keys',
    body: 'Each AI provider bills your own account. Add a key from Anthropic, OpenAI or Google.',
  },
];

/**
 * Who pays for the AI, as radio cards (native radios: keyboard and screen-reader friendly). Only shown when Replit AI
 * Integrations is available; the own keys stay saved whichever is chosen.
 */
export function AiSourcePicker({
  value,
  onChange,
  disabled,
  name = 'ai-source',
  legend = 'How should the AI be paid for?',
}: {
  value: AiSource | null;
  onChange: (v: AiSource) => void;
  disabled?: boolean;
  name?: string;
  legend?: string;
}) {
  return (
    <fieldset className="flex flex-col gap-2" disabled={disabled} aria-busy={disabled || undefined}>
      <legend className="mb-1.5 text-sm font-medium">{legend}</legend>
      {AI_SOURCE_OPTIONS.map((o) => (
        <label
          key={o.value}
          className={cx(
            'flex cursor-pointer gap-3 rounded-card border p-3.5 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--rm-focus)]',
            value === o.value ? 'border-accent bg-accent-soft' : 'border-line bg-surface hover:border-line-strong',
            disabled && 'cursor-wait opacity-70',
          )}
        >
          <input
            type="radio"
            name={name}
            value={o.value}
            checked={value === o.value}
            onChange={() => onChange(o.value)}
            className="mt-1 size-4 shrink-0 accent-[var(--rm-accent)]"
          />
          <span>
            <span className="block font-semibold">{o.title}</span>
            <span className="block text-sm text-ink-2">{o.body}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
