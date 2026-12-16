import { Check, ExternalLink, Hand } from 'lucide-react';
import type { HelpRequest } from '../../../../shared/types';
import { helpKindView } from '../../lib/agentView';
import { hostOf } from '../../lib/format';
import { useLive } from '../../lib/live';
import { latestStep } from '../../lib/liveState';
import { Button } from '../ui/Button';
import { Markdown } from '../ui/Markdown';
import { RelativeTime } from '../ui/RelativeTime';
import { PhaseDot } from '../agent/PhaseDot';
import { phaseView } from '../../lib/agentView';

/** Persistent slim strip while the owner holds the browser (the big Hand back button sits under the stage). */
export function DrivingBanner({ onHandBack, busy }: { onHandBack: () => void; busy: boolean }) {
  return (
    <div role="status" className="flex min-h-11 items-center gap-2.5 rounded-card bg-warn-soft py-1.5 pl-3.5 pr-1.5 text-sm">
      <Hand className="size-4.5 shrink-0 text-warn" aria-hidden />
      <p className="min-w-0 flex-1 font-semibold text-ink">
        You&rsquo;re driving &mdash; the agent is paused
        <span className="hidden font-normal text-ink-2 md:inline">. Taps, scrolling and typing go to the page.</span>
      </p>
      <span className="hidden shrink-0 sm:block">
        <Button size="sm" variant="ghost" loading={busy} onClick={onHandBack}>
          Hand back
        </Button>
      </span>
    </div>
  );
}

/**
 * The open help request that needs the browser (sign-in, human check, payment): what it asks, a shortcut that
 * takes control and opens the page it is about, and "Done — continue".
 */
export function HelpBanner({
  help,
  onOpenPage,
  onDone,
  busy,
  offline = false,
}: {
  help: HelpRequest;
  /** Present when the request names a page the browser is not showing yet. */
  onOpenPage: (() => void) | null;
  onDone: () => void;
  busy: boolean;
  /** The live connection is down: opening the page (which takes control and navigates) cannot work. */
  offline?: boolean;
}) {
  const view = helpKindView(help.kind);
  const Icon = view.icon;
  return (
    <section aria-label="Needs you" className="flex flex-col gap-2 rounded-card bg-info-soft px-3.5 py-3">
      <div className="flex items-start gap-2.5">
        <Icon className="mt-0.5 size-4.5 shrink-0 text-info" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="font-semibold leading-snug text-ink">{help.title}</p>
          {help.action ? <p className="text-sm font-semibold text-ink">Approve: {help.action.summary}</p> : null}
          {help.detail ? <Markdown text={help.detail} className="line-clamp-2 text-sm text-ink-2" /> : null}
        </div>
      </div>
      <div className="flex flex-wrap gap-2 sm:pl-7">
        {onOpenPage && help.url ? (
          <Button
            size="sm"
            icon={ExternalLink}
            onClick={onOpenPage}
            disabled={offline}
            aria-describedby={offline ? 'live-offline' : undefined}
            aria-label={`Take control and open ${hostOf(help.url)}`}
          >
            <span className="sm:hidden">Open the page</span>
            <span className="hidden sm:inline">Open {hostOf(help.url)}</span>
          </Button>
        ) : null}
        <Button size="sm" variant="primary" icon={Check} loading={busy} onClick={onDone}>
          Done &mdash; continue
        </Button>
      </div>
    </section>
  );
}

/** What the agent is doing right now: its latest step note, or the status line between steps. */
export function StepNote() {
  const events = useLive((s) => s.events);
  const agent = useLive((s) => s.agent);
  const step = latestStep(events);
  const working = agent?.phase === 'working';
  const note = working && step ? (step.title || String(step.data.note ?? '')) : agent?.detail || phaseView(agent?.phase).label;
  const index = typeof step?.data.index === 'number' ? step.data.index + 1 : null;
  return (
    <div className="flex items-start gap-3 rounded-card border border-line bg-surface px-4 py-3" aria-live="polite" aria-atomic="true">
      <PhaseDot phase={agent?.phase} className="mt-1.5" />
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium text-ink-3">
          {working && step ? (
            <>
              {index ? `Step ${index} · ` : ''}
              <RelativeTime iso={step.ts} />
            </>
          ) : (
            phaseView(agent?.phase).label
          )}
        </p>
        <p className="break-words text-[0.9375rem] leading-snug text-ink">{note}</p>
      </div>
    </div>
  );
}
