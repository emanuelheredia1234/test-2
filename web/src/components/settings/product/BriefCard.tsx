import { ChevronDown, CircleHelp, FileSearch, Pencil, Plus, X } from 'lucide-react';
import { useState } from 'react';
import type { Campaign, ProductBrief } from '../../../../../shared/types';
import { api, errorMessage } from '../../../lib/api';
import { useAppState } from '../../../lib/appState';
import { cx } from '../../../lib/cx';
import { toast } from '../../../lib/toast';
import { Button, IconButton } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { EmptyState } from '../../ui/EmptyState';
import { Field, TextArea, TextInput } from '../../ui/Field';
import { SectionHeading } from '../FormCard';
import { BRIEF_LISTS, BRIEF_TEXTS, briefProblem, briefToDraft, draftToBrief, emptyBrief, type BriefDraft } from './brief';

/** The product brief the agent wrote from the sources: a readable summary, and an editor for corrections. */
export function BriefCard({ campaign }: { campaign: Campaign }) {
  const [editing, setEditing] = useState(false);
  const brief = campaign.brief;
  return (
    <Card className="flex flex-col gap-4 p-4 sm:p-5" aria-labelledby="brief-title">
      <SectionHeading
        id="brief-title"
        title="Product brief"
        description="What the agent believes about the product. Correct anything wrong: it uses this in every message it writes."
        action={
          !editing ? (
            <Button size="sm" icon={Pencil} onClick={() => setEditing(true)} aria-label={brief ? 'Edit brief' : undefined}>
              {brief ? 'Edit' : 'Write it yourself'}
            </Button>
          ) : null
        }
      />
      {editing ? (
        <BriefEditor campaign={campaign} onDone={() => setEditing(false)} />
      ) : brief ? (
        <BriefView brief={brief} />
      ) : (
        <EmptyState icon={FileSearch} title="No brief yet" className="py-4">
          {campaign.status === 'active'
            ? 'The agent writes it after reading your website and files. It usually takes a few minutes.'
            : 'The agent writes it after reading your website and files, once the product is selling.'}
        </EmptyState>
      )}
    </Card>
  );
}

function BriefView({ brief }: { brief: ProductBrief }) {
  const [open, setOpen] = useState(false);
  const lists = BRIEF_LISTS.filter((l) => l.key !== 'unknowns' && brief[l.key].length);
  const facts = [
    { label: 'Category', value: brief.category },
    { label: 'Price', value: brief.pricing },
    { label: 'Offer', value: brief.offer },
    { label: 'Tone of voice', value: brief.tone },
  ].filter((f) => f.value);
  return (
    <div className="flex flex-col gap-4">
      {brief.unknowns.length ? (
        <div className="rounded-control border border-info/30 bg-info-soft p-3.5">
          <p className="flex items-center gap-2 text-sm font-semibold text-ink">
            <CircleHelp className="size-4 text-info" aria-hidden />
            It would like to know
          </p>
          <ul className="mt-1.5 flex list-disc flex-col gap-1 pl-6 text-sm text-ink-2">
            {brief.unknowns.map((u) => (
              <li key={u} className="break-words">
                {u}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-ink-3">Answer in Chat, or edit the brief.</p>
        </div>
      ) : null}
      <div>
        {brief.name ? <p className="text-lg font-semibold leading-snug">{brief.name}</p> : null}
        {brief.oneLiner ? <p className="mt-0.5 text-ink-2">{brief.oneLiner}</p> : null}
        {brief.description ? <p className="mt-2 whitespace-pre-wrap break-words text-sm text-ink-2">{brief.description}</p> : null}
      </div>
      {facts.length ? (
        <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
          {facts.map((f) => (
            <div key={f.label} className="flex min-w-0 flex-col gap-0.5">
              <dt className="text-ink-3">{f.label}</dt>
              <dd className="whitespace-pre-wrap break-words text-ink">{f.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      <div id="brief-details" className={cx('flex flex-col gap-4', !open && 'hidden')}>
        <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
          {lists.map((l) =>
            l.key === 'keywords' ? (
              <div key={l.key} className="flex flex-col gap-1.5 sm:col-span-2">
                <h3 className="text-sm text-ink-3">{l.label}</h3>
                <ul className="flex flex-wrap gap-1.5">
                  {brief.keywords.map((k) => (
                    <li key={k} className="rounded-full bg-surface-2 px-2.5 py-0.5 text-sm text-ink-2">
                      {k}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <div key={l.key} className="flex min-w-0 flex-col gap-1">
                <h3 className="text-sm text-ink-3">{l.label}</h3>
                <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-ink">
                  {brief[l.key].map((item) => (
                    <li key={item} className="break-words">
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
            ),
          )}
        </div>
        {brief.objections.length ? (
          <div className="flex flex-col gap-2">
            <h3 className="text-sm text-ink-3">Objections and answers</h3>
            <ul className="flex flex-col gap-2">
              {brief.objections.map((o, i) => (
                <li key={i} className="rounded-control bg-surface-2 px-3 py-2.5 text-sm">
                  <p className="break-words font-medium text-ink">“{o.objection}”</p>
                  <p className="mt-0.5 break-words text-ink-2">{o.answer}</p>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      {lists.length || brief.objections.length ? (
        <Button
          variant="ghost"
          size="sm"
          iconRight={ChevronDown}
          aria-expanded={open}
          aria-controls="brief-details"
          onClick={() => setOpen((o) => !o)}
          className={cx('self-start [&>svg:last-child]:transition-transform', open && '[&>svg:last-child]:rotate-180')}
        >
          {open ? 'Show less' : 'Show the full brief'}
        </Button>
      ) : null}
    </div>
  );
}

function BriefEditor({ campaign, onDone }: { campaign: Campaign; onDone: () => void }) {
  const { upsertCampaign } = useAppState();
  const [draft, setDraft] = useState<BriefDraft>(() => briefToDraft(campaign.brief ?? emptyBrief(campaign.name)));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof BriefDraft>(key: K, value: BriefDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const setObjection = (i: number, field: 'objection' | 'answer', value: string) =>
    set(
      'objections',
      draft.objections.map((o, j) => (j === i ? { ...o, [field]: value } : o)),
    );

  const save = async () => {
    const brief = draftToBrief(draft);
    const problem = briefProblem(brief);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await api.campaigns.update(campaign.id, { brief });
      upsertCampaign(updated);
      toast.success('Brief saved');
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {BRIEF_TEXTS.map((t) => (
          <Field key={t.key} label={t.label} optional className={t.multiline ? 'sm:col-span-2' : undefined}>
            {(p) =>
              t.multiline ? (
                <TextArea {...p} rows={t.key === 'description' ? 4 : 2} value={draft[t.key]} onChange={(e) => set(t.key, e.target.value)} />
              ) : (
                <TextInput {...p} value={draft[t.key]} onChange={(e) => set(t.key, e.target.value)} />
              )
            }
          </Field>
        ))}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {BRIEF_LISTS.map((l) => (
          <Field key={l.key} label={l.label} optional hint={`${l.hint} One per line.`}>
            {(p) => <TextArea {...p} rows={3} value={draft[l.key]} onChange={(e) => set(l.key, e.target.value)} />}
          </Field>
        ))}
      </div>
      <fieldset className="flex flex-col gap-3">
        <legend className="mb-1 text-sm font-medium text-ink">Objections and answers</legend>
        {draft.objections.map((o, i) => (
          <div key={i} className="flex gap-2 rounded-control bg-surface-2 p-3">
            <div className="grid min-w-0 flex-1 gap-2">
              <Field label={`Objection ${i + 1}`}>
                {(p) => <TextInput {...p} value={o.objection} onChange={(e) => setObjection(i, 'objection', e.target.value)} />}
              </Field>
              <Field label="Answer">
                {(p) => <TextArea {...p} rows={2} value={o.answer} onChange={(e) => setObjection(i, 'answer', e.target.value)} />}
              </Field>
            </div>
            <IconButton
              icon={X}
              label={`Remove objection ${i + 1}`}
              size="sm"
              onClick={() =>
                set(
                  'objections',
                  draft.objections.filter((_, j) => j !== i),
                )
              }
            />
          </div>
        ))}
        <Button
          size="sm"
          variant="ghost"
          icon={Plus}
          className="self-start"
          onClick={() => set('objections', [...draft.objections, { objection: '', answer: '' }])}
        >
          Add an objection
        </Button>
      </fieldset>
      {error ? (
        <p role="alert" className="text-sm text-bad">
          {error}
        </p>
      ) : null}
      <div className="flex flex-col-reverse gap-2 border-t border-line pt-4 sm:flex-row sm:justify-end">
        <Button variant="ghost" onClick={onDone} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={saving}>
          Save brief
        </Button>
      </div>
    </form>
  );
}
