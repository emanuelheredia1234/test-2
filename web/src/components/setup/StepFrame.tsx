import { Check } from 'lucide-react';
import type { ReactNode } from 'react';
import { cx } from '../../lib/cx';
import { SETUP_STEPS, type SetupStep } from '../../lib/setup';

const LABELS: Record<SetupStep, string> = {
  password: 'Password',
  keys: 'AI key',
  product: 'Product',
  business: 'Start',
};

/** Progress + heading shared by the four first-run steps. */
export function StepFrame({
  step,
  title,
  intro,
  children,
}: {
  step: SetupStep;
  title: string;
  intro: ReactNode;
  children: ReactNode;
}) {
  const index = SETUP_STEPS.indexOf(step);
  return (
    <>
      <nav aria-label="Setup progress">
        <p className="mb-2 text-sm font-medium text-ink-3">
          Step {index + 1} of {SETUP_STEPS.length}
        </p>
        <ol className="grid grid-cols-4 gap-1.5">
          {SETUP_STEPS.map((s, i) => (
            <li key={s} className="flex flex-col gap-1.5" aria-current={i === index ? 'step' : undefined}>
              <span className={cx('h-1.5 rounded-full', i <= index ? 'bg-accent' : 'bg-surface-3')} aria-hidden />
              <span className={cx('flex items-center gap-1 text-xs', i === index ? 'font-semibold text-ink' : 'text-ink-3')}>
                {i < index ? <Check className="size-3" aria-hidden /> : null}
                {LABELS[s]}
                {i < index ? <span className="sr-only"> (done)</span> : null}
              </span>
            </li>
          ))}
        </ol>
      </nav>
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        <div className="mt-1.5 text-ink-2">{intro}</div>
      </div>
      {children}
    </>
  );
}
