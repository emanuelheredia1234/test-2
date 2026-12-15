import { KeyRound, Power, Wallet } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { AgentStatus } from '../../../../shared/types';
import { api } from '../../lib/api';
import { useAsyncAction } from '../../lib/hooks';
import { live } from '../../lib/live';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';

/** Why the agent will not answer right now, with the fix one tap away. Null while it can reply. */
export function ChatBlocker({ agent }: { agent: AgentStatus | null }) {
  const enable = useAsyncAction(async () => live.setAgent(await api.agent.enable()), {
    errorPrefix: 'Could not switch the agent on',
  });
  if (!agent) return null;
  if (!agent.enabled) {
    return (
      <Banner
        tone="warn"
        icon={Power}
        title="The agent is switched off"
        actions={
          <Button size="sm" variant="primary" loading={enable.busy} onClick={() => void enable.run()}>
            Switch on
          </Button>
        }
      >
        It will read your messages and reply once you switch it back on.
      </Banner>
    );
  }
  if (agent.phase === 'no_provider') {
    return (
      <Banner
        tone="bad"
        icon={KeyRound}
        title="No working AI key"
        actions={
          <Link to="/settings" className="inline-flex min-h-9 items-center rounded-control px-3 text-sm font-semibold text-accent underline-offset-2 hover:underline pointer-coarse:min-h-11">
            Open settings
          </Link>
        }
      >
        The agent needs an AI key before it can reply.
      </Banner>
    );
  }
  if (agent.phase === 'budget_exhausted') {
    return (
      <Banner tone="info" icon={Wallet} title="Today’s budget is used up">
        Replies resume after midnight UTC, or sooner if you raise the daily budget in Settings.
      </Banner>
    );
  }
  return null;
}

/** Three calm dots in an agent-style bubble while a chat run is answering. */
export function Thinking() {
  return (
    <li className="flex items-start" aria-hidden>
      <div className="flex h-10 items-center gap-1.5 rounded-[1.1rem] rounded-bl-md border border-line bg-surface px-4 shadow-card">
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            className="size-1.5 animate-breathe rounded-full bg-ink-3"
            style={{ animationDelay: `${i * 0.25}s` }}
          />
        ))}
      </div>
    </li>
  );
}
