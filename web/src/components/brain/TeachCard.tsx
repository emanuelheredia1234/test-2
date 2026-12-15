import { ArrowRight, CirclePlay, Globe, GraduationCap, Lightbulb } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { Campaign, Task } from '../../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { useResource } from '../../lib/hooks';
import { useLiveEvent } from '../../lib/live';
import { normalizeWebUrl } from '../../lib/url';
import { Badge, type Tone } from '../ui/Badge';
import { Banner } from '../ui/Banner';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Field, TextArea, TextInput } from '../ui/Field';
import { RelativeTime } from '../ui/RelativeTime';
import { isYoutubeUrl } from './logic';

const STATUS: Record<Task['status'], { label: string; tone: Tone }> = {
  todo: { label: 'Queued', tone: 'neutral' },
  in_progress: { label: 'Studying now', tone: 'accent' },
  blocked: { label: 'Needs you', tone: 'warn' },
  done: { label: 'Learned', tone: 'good' },
  failed: { label: 'Failed', tone: 'bad' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

/** "Teach it": give the agent a page, a YouTube video or a topic; the server queues a learning task. */
export function TeachCard({ campaign }: { campaign: Campaign | null }) {
  const [url, setUrl] = useState('');
  const [topic, setTopic] = useState('');
  const [errors, setErrors] = useState<{ url?: string; form?: string }>({});
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState<Task | null>(null);
  const bannerRef = useRef<HTMLDivElement>(null);
  const queuedId = queued?.id;
  useEffect(() => {
    // On a phone the confirmation lands below the fold: bring it into view once.
    if (queuedId)
      bannerRef.current?.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }, [queuedId]);
  const tasks = useResource(campaign ? `brain:learning:${campaign.id}` : null, (signal) =>
    api.tasks.list({ campaignId: campaign?.id, limit: 200 }, signal),
  );
  useLiveEvent(['task.updated'], (ev) => {
    const task = ev.data.task as Task | undefined;
    if (task?.kind === 'learning' && task.campaignId === campaign?.id) {
      tasks.mutate((list) => {
        const cur = list ?? [];
        return cur.some((t) => t.id === task.id) ? cur.map((t) => (t.id === task.id ? task : t)) : [task, ...cur];
      });
      if (queued?.id === task.id) setQueued(task);
    }
  });

  const normalized = url.trim() ? normalizeWebUrl(url) : null;
  const kind = normalized ? (isYoutubeUrl(normalized) ? 'video' : 'page') : null;
  const recent = (tasks.data ?? [])
    .filter((t) => t.kind === 'learning')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 4);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!campaign) return;
    const next: typeof errors = {};
    if (url.trim() && !normalized) next.url = 'That does not look like a web address.';
    if (!url.trim() && !topic.trim()) next.form = 'Give it a link or a topic to study.';
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      const task = await api.learn({ campaignId: campaign.id, url: normalized ?? undefined, topic: topic.trim() || undefined });
      setQueued(task);
      tasks.mutate((list) => [task, ...(list ?? []).filter((t) => t.id !== task.id)]);
      setUrl('');
      setTopic('');
    } catch (err) {
      setErrors({ form: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="flex flex-col gap-4 p-4 sm:p-5" aria-labelledby="teach-title">
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-accent-soft text-accent">
          <GraduationCap className="size-5" aria-hidden />
        </span>
        <div className="min-w-0">
          <h2 id="teach-title" className="text-[1.0625rem] font-semibold tracking-tight">
            Teach it
          </h2>
          <p className="text-sm text-ink-3">
            Give it an article, a YouTube video or a topic. It studies it and keeps what helps it sell in its playbook.
          </p>
        </div>
      </div>
      {!campaign ? (
        <p className="text-sm text-ink-3">Add a product first: it studies with your product in mind.</p>
      ) : (
        <form onSubmit={submit} noValidate className="flex flex-col gap-4">
          <Field
            label="Link to study"
            optional
            error={errors.url}
            hint={
              kind === 'video' ? (
                <span className="inline-flex items-center gap-1.5">
                  <CirclePlay className="size-4" aria-hidden /> YouTube video: it watches it and takes notes.
                </span>
              ) : kind === 'page' ? (
                <span className="inline-flex items-center gap-1.5">
                  <Globe className="size-4" aria-hidden /> Web page: it reads it and takes notes.
                </span>
              ) : (
                'A web page or a YouTube video.'
              )
            }
          >
            {(p) => (
              <TextInput
                {...p}
                type="url"
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="https://…"
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  if (errors.url || errors.form) setErrors({});
                }}
              />
            )}
          </Field>
          <Field label="Topic or question" optional hint="E.g. “how to write cold e-mails that get replies”.">
            {(p) => (
              <TextArea
                {...p}
                rows={2}
                maxLength={1000}
                value={topic}
                onChange={(e) => {
                  setTopic(e.target.value);
                  if (errors.form) setErrors({});
                }}
              />
            )}
          </Field>
          {errors.form ? (
            <p role="alert" className="text-sm text-bad">
              {errors.form}
            </p>
          ) : null}
          <Button type="submit" variant="primary" icon={Lightbulb} loading={busy} className="w-full sm:w-auto sm:self-start">
            Start studying
          </Button>
        </form>
      )}
      {queued ? (
        <div ref={bannerRef} className="scroll-mb-24">
          <Banner
            tone="good"
            live="polite"
            title="Added to its work"
            actions={
              <Link
                to={`/work?task=${encodeURIComponent(queued.id)}`}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-control px-2 text-sm font-semibold text-accent hover:underline"
              >
                See it in Work
                <ArrowRight className="size-4" aria-hidden />
              </Link>
            }
          >
            <span className="break-words">“{queued.title}” is queued. It starts at its next free moment.</span>
          </Banner>
        </div>
      ) : null}
      {recent.length ? (
        <div className="flex flex-col gap-2 border-t border-line pt-4">
          <h3 className="text-sm font-semibold text-ink">Recent studies</h3>
          <ul className="flex flex-col gap-2">
            {recent.map((t) => (
              <li key={t.id} className="flex items-start gap-2">
                <span className="min-w-0 flex-1">
                  <Link
                    to={`/work?task=${encodeURIComponent(t.id)}`}
                    className="line-clamp-2 break-words rounded-sm text-sm text-ink hover:text-accent hover:underline"
                  >
                    {t.title.replace(/^Study:\s*/, '')}
                  </Link>
                  <span className="block text-xs text-ink-3">
                    <RelativeTime iso={t.finishedAt ?? t.createdAt} />
                  </span>
                </span>
                <Badge tone={STATUS[t.status].tone} className="shrink-0">
                  {STATUS[t.status].label}
                </Badge>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Card>
  );
}
