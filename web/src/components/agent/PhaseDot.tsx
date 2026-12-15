import type { AgentPhase } from '../../../../shared/types';
import { cx } from '../../lib/cx';

const DOT: Record<AgentPhase, string> = {
  working: 'bg-accent',
  starting: 'bg-info',
  idle: 'bg-ink-3',
  waiting_human: 'bg-warn',
  budget_exhausted: 'bg-warn',
  no_provider: 'bg-bad',
  no_campaign: 'bg-warn',
  stopped: 'bg-ink-3',
  error: 'bg-bad',
};

/** Small status dot; breathes while the agent works (still under reduced motion). Decorative: pair with text. */
export function PhaseDot({ phase, className }: { phase: AgentPhase | undefined; className?: string }) {
  const p = phase ?? 'idle';
  return (
    <span aria-hidden className={cx('relative inline-flex size-2.5 shrink-0', className)}>
      {p === 'working' ? <span className="absolute inset-0 animate-breathe rounded-full bg-accent/40" /> : null}
      <span className={cx('relative inline-flex size-2.5 rounded-full', DOT[p])} />
    </span>
  );
}
