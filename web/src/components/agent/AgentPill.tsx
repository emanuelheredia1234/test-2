import { Link } from 'react-router-dom';
import { phaseView } from '../../lib/agentView';
import { cx } from '../../lib/cx';
import { useLive } from '../../lib/live';
import { PhaseDot } from './PhaseDot';

/** Compact "what the agent is doing" chip for the phone top bar; links to the Home hero. */
export function AgentPill({ className }: { className?: string }) {
  const agent = useLive((s) => s.agent);
  const view = phaseView(agent?.phase);
  return (
    <Link
      to="/"
      className={cx(
        'inline-flex min-h-11 max-w-[11rem] items-center gap-2 rounded-full px-3 text-sm font-medium text-ink-2 hover:bg-surface-2',
        className,
      )}
      aria-label={`Agent: ${view.label}${agent?.detail ? `. ${agent.detail}` : ''}`}
    >
      <PhaseDot phase={agent?.phase} />
      <span className="truncate">{view.label}</span>
    </Link>
  );
}
