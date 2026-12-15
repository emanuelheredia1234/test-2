import type { AutonomyMode } from '../../../../shared/types';
import { cx } from '../../lib/cx';

export const AUTONOMY_OPTIONS: readonly { value: AutonomyMode; title: string; body: string }[] = [
  {
    value: 'full',
    title: 'Full autonomy',
    body: 'Acts on its own. Still stops for sign-ins, 2-step codes, human checks and payments above your allowance.',
  },
  {
    value: 'balanced',
    title: 'Balanced',
    body: 'Also asks before creating new accounts, the first post on a new channel and messaging people directly.',
  },
  {
    value: 'supervised',
    title: 'Supervised',
    body: 'Asks before everything other people would see: publishing, posting, sending and signing up.',
  },
];

/** Autonomy mode as radio cards (native radios: keyboard and screen-reader friendly). */
export function AutonomyPicker({
  value,
  onChange,
  name = 'autonomy',
}: {
  value: AutonomyMode;
  onChange: (v: AutonomyMode) => void;
  name?: string;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1.5 text-sm font-medium">How independent should it be?</legend>
      {AUTONOMY_OPTIONS.map((o) => (
        <label
          key={o.value}
          className={cx(
            'flex cursor-pointer gap-3 rounded-card border p-3.5 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--rm-focus)]',
            value === o.value ? 'border-accent bg-accent-soft' : 'border-line bg-surface hover:border-line-strong',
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
