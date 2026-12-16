import { AlarmClock, ArrowRight, CircleAlert, CircleStop, MonitorPlay } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { AgentStatus } from '../../../../shared/types';
import { api } from '../../lib/api';
import { phaseView } from '../../lib/agentView';
import { useAppState } from '../../lib/appState';
import { cx } from '../../lib/cx';
import { formatRelative, formatUsd } from '../../lib/format';
import { useAsyncAction, useNow } from '../../lib/hooks';
import { live, useLive } from '../../lib/live';
import { PhaseDot } from '../agent/PhaseDot';
import { Button } from '../ui/Button';
import { Skeleton } from '../ui/Skeleton';
import { Switch } from '../ui/Switch';
import { Meter } from '../viz/Meter';

/**
 * Shown under the phase label when the server sends no detail. Like the server's details, each one reads as the
 * next sentence after the label ("Switched off" → "Turn it on to let it work."), never repeating it.
 */
const FALLBACK_DETAIL: Record<AgentStatus['phase'], string> = {
  working: 'On its current task.',
  starting: 'Getting ready to work.',
  idle: 'Resting until the next task is due.',
  waiting_human: 'Everything it can do next needs you first.',
  budget_exhausted: 'Today’s AI budget is used up. It continues tomorrow.',
  no_provider: 'Add an AI provider key so it can think.',
  no_campaign: 'Give it a product to sell.',
  stopped: 'Turn it on to let it work.',
  error: 'Something went wrong. It will retry on its own.',
};

/** The hero: what the agent is doing right now, its on/off switch and today's spend. */
export function StatusHero() {
  const agent = useLive((s) => s.agent);
  const { campaign, state } = useAppState();
  const now = useNow(15_000);
  const toggle = useAsyncAction(async (on: boolean) => live.setAgent(await (on ? api.agent.enable() : api.agent.disable())), {
    errorPrefix: 'Could not switch the agent',
  });
  const stop = useAsyncAction(async () => live.setAgent(await api.agent.stopRun()), { errorPrefix: 'Could not stop the run' });
  const wake = useAsyncAction(async () => live.setAgent(await api.agent.wake()), { errorPrefix: 'Could not wake the agent' });

  if (!agent) {
    return (
      <section className="flex flex-col gap-4 rounded-card border border-line bg-surface p-5" aria-label="Agent status">
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-7 w-4/5" />
        <Skeleton className="h-2 w-full" />
      </section>
    );
  }

  const view = phaseView(agent.phase);
  const detail = agent.detail?.trim() || FALLBACK_DETAIL[agent.phase];
  const run = agent.currentRun;
  // While it works on a task the headline already is the task's title: no need for a "Task" row repeating it.
  const task = agent.currentTask && agent.currentTask.title.trim() !== detail ? agent.currentTask : null;
  const hasDraft = state.campaigns.some((c) => c.status === 'draft');

  return (
    <section
      aria-labelledby="hero-phase"
      className={cx('relative flex flex-col gap-4 overflow-hidden rounded-card border border-line p-5 shadow-card', view.wash)}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0" aria-live="polite" aria-atomic="true">
          <p id="hero-phase" className="flex items-center gap-2 text-sm font-semibold text-ink-2">
            <PhaseDot phase={agent.phase} />
            {view.label}
            {run && agent.phase === 'working' ? (
              <span className="font-normal text-ink-3">
                {' · '}step {run.steps + 1}
              </span>
            ) : null}
          </p>
          <p className="mt-2 text-[1.3125rem] font-semibold leading-snug tracking-tight text-ink sm:text-2xl">{detail}</p>
        </div>
        <Switch
          checked={agent.enabled}
          onChange={(on) => void toggle.run(on)}
          busy={toggle.busy}
          label={agent.enabled ? 'On' : 'Off'}
          className="shrink-0"
        />
      </div>

      {task || run || campaign ? (
        <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          {task ? (
            <div className="flex min-w-0 gap-1.5">
              <dt className="shrink-0 text-ink-3">Task</dt>
              <dd className="truncate text-ink-2">{task.title}</dd>
            </div>
          ) : run && !agent.currentTask && run.title.trim() !== detail ? (
            <div className="min-w-0">
              <dt className="sr-only">Run</dt>
              <dd className="truncate text-ink-2">{run.title}</dd>
            </div>
          ) : null}
          {campaign ? (
            <div className="flex min-w-0 gap-1.5">
              <dt className="shrink-0 text-ink-3">Selling</dt>
              <dd className="truncate text-ink-2">{campaign.name}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {agent.phase === 'idle' && agent.nextWakeAt ? (
        <p className="flex items-center gap-1.5 text-sm text-ink-2">
          <AlarmClock className="size-4 text-ink-3" aria-hidden />
          Next check {formatRelative(agent.nextWakeAt, now)}
        </p>
      ) : null}

      {agent.lastError && (agent.phase === 'error' || agent.phase === 'no_provider') ? (
        <p className="flex items-start gap-1.5 text-sm text-bad">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{agent.lastError}</span>
        </p>
      ) : null}

      <Meter
        label="AI spend today"
        value={agent.spentTodayUsd}
        max={agent.dailyBudgetUsd}
        valueText={`${formatUsd(agent.spentTodayUsd)} of ${formatUsd(agent.dailyBudgetUsd)}`}
      />

      <div className="flex flex-wrap gap-2">
        {agent.phase === 'working' ? (
          <>
            <Link
              to="/live"
              className="inline-flex min-h-11 items-center gap-2 rounded-control bg-accent px-4 font-medium text-accent-ink hover:bg-accent-strong"
            >
              <MonitorPlay className="size-4" aria-hidden />
              Watch live
            </Link>
            <Button icon={CircleStop} onClick={() => void stop.run()} loading={stop.busy}>
              Stop this run
            </Button>
          </>
        ) : null}
        {agent.phase === 'idle' && agent.enabled ? (
          <Button icon={AlarmClock} onClick={() => void wake.run()} loading={wake.busy}>
            Start the next task now
          </Button>
        ) : null}
        {agent.phase === 'no_provider' ? (
          <CtaLink to="/settings" label="Add an AI key" />
        ) : null}
        {agent.phase === 'no_campaign' ? (
          <CtaLink to={hasDraft ? '/setup' : '/settings'} label={hasDraft ? 'Finish setup and start' : 'Add a product'} />
        ) : null}
        {agent.phase === 'budget_exhausted' ? <CtaLink to="/settings" label="Change the daily budget" /> : null}
      </div>
    </section>
  );
}

function CtaLink({ to, label }: { to: string; label: string }) {
  return (
    <Link
      to={to}
      className="inline-flex min-h-11 items-center gap-2 rounded-control bg-accent px-4 font-medium text-accent-ink hover:bg-accent-strong"
    >
      {label}
      <ArrowRight className="size-4" aria-hidden />
    </Link>
  );
}
