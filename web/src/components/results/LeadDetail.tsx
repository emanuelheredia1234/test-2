import { BadgeDollarSign, Mail, Phone, Save, Trash2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { LandingPage, Lead, LeadStatus, TrackedLink } from '../../../../shared/types';
import { api } from '../../lib/api';
import { cx } from '../../lib/cx';
import { formatDateTime, formatMoney } from '../../lib/format';
import { useAsyncAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { Badge, TONE_SOFT } from '../ui/Badge';
import { Button } from '../ui/Button';
import { useConfirm } from '../ui/ConfirmDialog';
import { CopyButton } from '../ui/CopyButton';
import { Field, TextArea, TextInput } from '../ui/Field';
import { RelativeTime } from '../ui/RelativeTime';
import { LEAD_STATUSES, LEAD_STATUS_VIEW, leadExtraFields, leadName, leadOrigin, leadStatusView, parseAmount } from './resultsLogic';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 py-2.5 sm:flex-row sm:gap-4">
      <dt className="shrink-0 text-sm text-ink-3 sm:w-32">{label}</dt>
      <dd className="min-w-0 break-words text-[0.9375rem] text-ink">{children}</dd>
    </div>
  );
}

/**
 * Everything about one lead: contact, every submitted field (rendered as text: visitors wrote it), where it
 * came from, status, deal value and notes, plus "record a sale" and delete.
 */
export function LeadDetail({
  lead,
  pages,
  links,
  onChange,
  onDeleted,
  onRecordSale,
  headingLevel = 2,
}: {
  lead: Lead;
  pages: readonly LandingPage[];
  links: readonly TrackedLink[];
  onChange: (lead: Lead) => void;
  onDeleted: (id: string) => void;
  onRecordSale: (lead: Lead) => void;
  headingLevel?: 2 | 3;
}) {
  const origin = leadOrigin(lead, pages, links);
  const extras = leadExtraFields(lead);
  const status = leadStatusView(lead.status);
  const { confirm, dialog } = useConfirm();
  const [notes, setNotes] = useState(lead.notes);
  const [value, setValue] = useState(lead.value === null ? '' : String(lead.value));
  const [valueTouched, setValueTouched] = useState(false);

  // A different lead (or a fresh copy from the server) resets the editable fields.
  useEffect(() => {
    setNotes(lead.notes);
    setValue(lead.value === null ? '' : String(lead.value));
    setValueTouched(false);
  }, [lead.id, lead.notes, lead.value]);

  const parsedValue = parseAmount(value);
  const dirty = notes !== lead.notes || (parsedValue.error === null && parsedValue.value !== lead.value);
  const notesError = notes.length > 5000 ? 'Keep notes under 5,000 characters.' : null;

  const setStatus = useAsyncAction(
    async (next: LeadStatus) => {
      const before = lead;
      onChange({ ...lead, status: next });
      try {
        onChange(await api.leads.update(lead.id, { status: next }));
      } catch (err) {
        onChange(before);
        throw err;
      }
    },
    { errorPrefix: 'The status was not changed' },
  );

  const save = useAsyncAction(
    async () => {
      const updated = await api.leads.update(lead.id, { notes, value: parsedValue.value });
      onChange(updated);
      toast.success('Lead saved');
    },
    { errorPrefix: 'The lead was not saved' },
  );

  const remove = useAsyncAction(
    async () => {
      await api.leads.remove(lead.id);
      onDeleted(lead.id);
      toast.success('Lead deleted');
    },
    { errorPrefix: 'The lead was not deleted' },
  );

  const H = headingLevel === 2 ? 'h2' : 'h3';
  return (
    <article className="flex flex-col gap-5" aria-labelledby={`lead-${lead.id}-name`}>
      <header className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={status.tone} icon={status.icon}>
            {status.label}
          </Badge>
          {lead.value !== null ? <span className="text-sm font-semibold text-ink">{formatMoney(lead.value)}</span> : null}
        </div>
        <H id={`lead-${lead.id}-name`} className="break-words text-lg font-semibold leading-snug text-ink">
          {leadName(lead)}
        </H>
        <p className="text-sm text-ink-3">
          Arrived <RelativeTime iso={lead.createdAt} /> · {formatDateTime(lead.createdAt)}
        </p>
      </header>

      {lead.email || lead.phone ? (
        <div className="flex flex-col gap-2">
          {lead.email ? (
            <div className="flex items-center gap-1 rounded-control border border-line py-1 pl-3 pr-1">
              <Mail className="size-4 shrink-0 text-ink-3" aria-hidden />
              <a href={`mailto:${lead.email}`} className="min-w-0 flex-1 truncate py-2 pl-1 text-accent hover:underline">
                {lead.email}
              </a>
              <CopyButton text={lead.email} label="Copy e-mail address" />
            </div>
          ) : null}
          {lead.phone ? (
            <div className="flex items-center gap-1 rounded-control border border-line py-1 pl-3 pr-1">
              <Phone className="size-4 shrink-0 text-ink-3" aria-hidden />
              <a href={`tel:${lead.phone.replace(/[^\d+]/g, '')}`} className="min-w-0 flex-1 truncate py-2 pl-1 text-accent hover:underline">
                {lead.phone}
              </a>
              <CopyButton text={lead.phone} label="Copy phone number" />
            </div>
          ) : null}
        </div>
      ) : null}

      {lead.message ? (
        <section aria-label="Message" className="rounded-control bg-surface-2 px-4 py-3">
          <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-3">Message</p>
          <p className="whitespace-pre-wrap break-words text-[0.9375rem] text-ink">{lead.message}</p>
        </section>
      ) : null}

      <dl className="divide-y divide-line border-y border-line">
        <Row label="Came from">
          <span className="font-medium">{origin.label}</span>
          {origin.parts.length ? <span className="mt-0.5 block text-sm text-ink-3">{origin.parts.join(' · ')}</span> : null}
        </Row>
        {extras.map(([k, v]) => (
          <Row key={k} label={k.charAt(0).toUpperCase() + k.slice(1)}>
            <span className="whitespace-pre-wrap">{v}</span>
          </Row>
        ))}
      </dl>

      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="mb-2 text-sm font-medium text-ink">Status</legend>
        <div role="radiogroup" aria-label="Lead status" className="grid grid-cols-3 gap-2">
          {LEAD_STATUSES.map((s) => {
            const v = LEAD_STATUS_VIEW[s];
            const on = lead.status === s;
            const Icon = v.icon;
            return (
              <button
                key={s}
                type="button"
                role="radio"
                aria-checked={on}
                disabled={setStatus.busy}
                onClick={() => !on && void setStatus.run(s)}
                className={cx(
                  'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-control border px-3 text-sm font-medium transition-colors',
                  on ? cx(TONE_SOFT[v.tone], 'border-current') : 'border-line-strong bg-surface text-ink-2 hover:bg-surface-2',
                )}
              >
                <Icon className="size-4 shrink-0" aria-hidden />
                {v.label}
              </button>
            );
          })}
        </div>
      </fieldset>

      <div className="flex flex-col gap-4">
        <Field label="Deal value" optional hint="What this lead is worth to you, in your account currency." error={valueTouched ? parsedValue.error : null}>
          {(p) => (
            <TextInput
              {...p}
              inputMode="decimal"
              autoComplete="off"
              placeholder="0.00"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onBlur={() => setValueTouched(true)}
              className="max-w-48"
            />
          )}
        </Field>
        <Field label="Notes" optional error={notesError}>
          {(p) => (
            <TextArea
              {...p}
              rows={4}
              maxLength={5000}
              placeholder="Called on Tuesday, wants a quote for 30 copies…"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          )}
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="primary"
            icon={Save}
            disabled={!dirty || !!notesError || !!parsedValue.error}
            loading={save.busy}
            onClick={() => {
              setValueTouched(true);
              if (!parsedValue.error && !notesError) void save.run();
            }}
          >
            Save notes and value
          </Button>
          <Button icon={BadgeDollarSign} onClick={() => onRecordSale(lead)}>
            Record a sale
          </Button>
        </div>
      </div>

      <div className="border-t border-line pt-4">
        <Button
          variant="danger"
          icon={Trash2}
          loading={remove.busy}
          onClick={async () => {
            const ok = await confirm({
              title: 'Delete this lead?',
              body: `${leadName(lead)} and your notes are removed for good. Sales already recorded stay in Results.`,
              confirmLabel: 'Delete lead',
            });
            if (ok) void remove.run();
          }}
        >
          Delete lead
        </Button>
      </div>
      {dialog}
    </article>
  );
}
