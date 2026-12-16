import { Check, ExternalLink, MonitorPlay, Send, X } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import type { HelpRequest } from '../../../../shared/types';
import { helpKindView } from '../../lib/agentView';
import { hostOf } from '../../lib/format';
import { Button } from '../ui/Button';
import { TextArea } from '../ui/Field';
import { Markdown } from '../ui/Markdown';
import { RelativeTime } from '../ui/RelativeTime';

/** Default answer when the owner finished something in the live browser. */
export const DONE_RESPONSE = 'Done — I finished it in the browser. Please continue.';

/**
 * One open help request: what the agent needs, quick replies, a free-text answer, "Open browser" for
 * sign-ins/checks/payments, and dismiss. Resolving is delegated so the list can update optimistically.
 */
export function HelpCard({
  help,
  onResolve,
  onDismiss,
}: {
  help: HelpRequest;
  onResolve: (help: HelpRequest, response: string) => Promise<boolean>;
  onDismiss: (help: HelpRequest) => Promise<boolean>;
}) {
  const view = helpKindView(help.kind);
  const Icon = view.icon;
  const navigate = useNavigate();
  const [answer, setAnswer] = useState('');
  const [writing, setWriting] = useState(help.options.length === 0 && !view.needsBrowser);
  const [busy, setBusy] = useState<string | null>(null);
  const titleId = useId();
  const answerId = useId();

  const resolve = async (response: string, key: string) => {
    setBusy(key);
    const ok = await onResolve(help, response);
    if (!ok) setBusy(null);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (answer.trim()) void resolve(answer.trim(), 'text');
  };

  return (
    <article aria-labelledby={titleId} className="flex flex-col gap-3 rounded-card border border-warn/35 bg-surface p-4 shadow-card">
      <div className="flex items-center justify-between gap-2 text-xs font-semibold text-warn">
        <span className="inline-flex items-center gap-1.5">
          <Icon className="size-4" aria-hidden />
          {view.label}
        </span>
        <RelativeTime iso={help.createdAt} className="font-normal text-ink-3" />
      </div>
      <div className="flex flex-col gap-1.5">
        <h3 id={titleId} className="text-[1.0625rem] font-semibold leading-snug text-ink">
          {help.title}
        </h3>
        {help.action ? <p className="text-[0.9375rem] font-semibold text-ink">Approve: {help.action.summary}</p> : null}
        {help.detail ? <Markdown text={help.detail} className="text-[0.9375rem] text-ink-2" /> : null}
        {help.url ? (
          <a
            href={help.url}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="inline-flex w-fit items-center gap-1 text-sm text-accent underline-offset-2 hover:underline"
          >
            {hostOf(help.url)}
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        ) : null}
      </div>

      {view.needsBrowser ? (
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" icon={MonitorPlay} onClick={() => navigate(`/live?help=${encodeURIComponent(help.id)}`)}>
            Open browser
          </Button>
          <Button icon={Check} loading={busy === 'done'} disabled={busy !== null} onClick={() => void resolve(DONE_RESPONSE, 'done')}>
            Done
          </Button>
        </div>
      ) : null}

      {help.options.length ? (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Quick replies">
          {help.options.map((option, i) => (
            <Button
              key={option}
              variant={view.needsBrowser || i > 0 ? 'secondary' : 'primary'}
              loading={busy === `opt:${option}`}
              disabled={busy !== null}
              onClick={() => void resolve(option, `opt:${option}`)}
              className="max-w-full"
            >
              <span className="truncate">{option}</span>
            </Button>
          ))}
        </div>
      ) : null}

      {writing ? (
        <form onSubmit={submit} className="flex flex-col gap-2">
          <label htmlFor={answerId} className="sr-only">
            Your answer
          </label>
          <TextArea
            id={answerId}
            rows={2}
            placeholder="Type your answer"
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(e);
            }}
          />
          <div className="flex gap-2">
            <Button type="submit" variant="primary" icon={Send} loading={busy === 'text'} disabled={busy !== null || !answer.trim()}>
              Send answer
            </Button>
          </div>
        </form>
      ) : null}

      <div className="flex flex-wrap items-center gap-1 border-t border-line pt-2">
        {!writing ? (
          <Button size="sm" variant="ghost" onClick={() => setWriting(true)}>
            Write an answer
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          icon={X}
          disabled={busy !== null}
          onClick={async () => {
            setBusy('dismiss');
            if (!(await onDismiss(help))) setBusy(null);
          }}
        >
          Dismiss
        </Button>
      </div>
    </article>
  );
}
