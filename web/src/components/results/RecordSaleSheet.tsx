import { BadgeDollarSign } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type { Campaign, Conversion, Lead } from '../../../../shared/types';
import { api } from '../../lib/api';
import { formatMoney } from '../../lib/format';
import { useAsyncAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';
import { Button } from '../ui/Button';
import { Field, Select, TextArea, TextInput } from '../ui/Field';
import { Sheet } from '../ui/Sheet';
import { isCurrencyCode, leadName, leadStatusView, parseAmount } from './resultsLogic';

/**
 * Record a sale by hand: amount (optional), currency, the lead who bought (optional) and a note. When a lead is
 * picked it can be marked as won in the same step.
 */
export function RecordSaleSheet({
  open,
  onClose,
  campaign,
  leads,
  lead: presetLead,
  onRecorded,
}: {
  open: boolean;
  onClose: () => void;
  campaign: Campaign;
  leads: readonly Lead[];
  /** Pre-selects this lead (opened from a lead's detail). */
  lead?: Lead | null;
  onRecorded?: (conversion: Conversion, wonLead: Lead | null) => void;
}) {
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [leadId, setLeadId] = useState('');
  const [note, setNote] = useState('');
  const [markWon, setMarkWon] = useState(true);
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    if (!open) return;
    setAmount(presetLead?.value ? String(presetLead.value) : '');
    setCurrency('USD');
    setLeadId(presetLead?.id ?? '');
    setNote('');
    setMarkWon(true);
    setTouched(false);
  }, [open, presetLead]);

  const parsed = parseAmount(amount);
  const currencyError = isCurrencyCode(currency) ? null : 'Use a 3-letter currency code such as USD or EUR.';
  const noteError = note.length > 1000 ? 'Keep the note under 1,000 characters.' : null;
  const chosen = leads.find((l) => l.id === leadId) ?? (presetLead?.id === leadId ? presetLead : null);
  const canMarkWon = !!chosen && chosen.status !== 'won';

  const save = useAsyncAction(
    async () => {
      const conversion = await api.conversions.create({
        campaignId: campaign.id,
        leadId: leadId || null,
        amount: parsed.value,
        currency: currency.trim().toUpperCase(),
        note: note.trim() || undefined,
      });
      let won: Lead | null = null;
      if (chosen && canMarkWon && markWon) {
        try {
          won = await api.leads.update(chosen.id, {
            status: 'won',
            ...(chosen.value === null && parsed.value !== null ? { value: parsed.value } : {}),
          });
        } catch {
          toast.error('The sale was recorded, but the lead could not be marked as won.');
        }
      }
      return { conversion, won };
    },
    { errorPrefix: 'The sale was not recorded' },
  );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (parsed.error || currencyError || noteError) return;
    const out = await save.run();
    if (!out) return;
    toast.success(
      out.conversion.amount !== null ? `Sale of ${formatMoney(out.conversion.amount, out.conversion.currency)} recorded` : 'Sale recorded',
    );
    onRecorded?.(out.conversion, out.won);
    onClose();
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Record a sale"
      footer={
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={BadgeDollarSign} type="submit" form="record-sale" loading={save.busy}>
            Record sale
          </Button>
        </div>
      }
    >
      <form id="record-sale" className="flex flex-col gap-4" onSubmit={(e) => void submit(e)} noValidate>
        <p className="text-sm text-ink-2">
          For sales that happened outside Rainmaker&rsquo;s tracking, such as a phone order. It counts in Results straight away.
        </p>
        <div className="grid grid-cols-[minmax(0,1fr)_6.5rem] gap-3">
          <Field label="Amount" optional error={touched ? parsed.error : null}>
            {(p) => (
              <TextInput
                {...p}
                inputMode="decimal"
                autoComplete="off"
                placeholder="19.00"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                onBlur={() => setTouched(true)}
              />
            )}
          </Field>
          <Field label="Currency" error={touched ? currencyError : null}>
            {(p) => (
              <TextInput
                {...p}
                maxLength={3}
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
                value={currency}
                onChange={(e) => setCurrency(e.target.value.toUpperCase())}
              />
            )}
          </Field>
        </div>
        <Field label="Who bought" optional hint={leads.length ? undefined : 'No leads yet. You can still record the sale.'}>
          {(p) => (
            <Select {...p} value={leadId} onChange={(e) => setLeadId(e.target.value)}>
              <option value="">Not one of my leads</option>
              {presetLead && !leads.some((l) => l.id === presetLead.id) ? (
                <option value={presetLead.id}>{leadName(presetLead)}</option>
              ) : null}
              {leads.map((l) => (
                <option key={l.id} value={l.id}>
                  {leadName(l)} · {leadStatusView(l.status).label}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {canMarkWon ? (
          <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
            <input type="checkbox" className="size-5 accent-[var(--rm-accent)]" checked={markWon} onChange={(e) => setMarkWon(e.target.checked)} />
            Mark {chosen ? leadName(chosen) : 'this lead'} as won
          </label>
        ) : null}
        <Field label="Note" optional error={noteError}>
          {(p) => <TextArea {...p} rows={2} maxLength={1000} placeholder="Paid by bank transfer" value={note} onChange={(e) => setNote(e.target.value)} />}
        </Field>
      </form>
    </Sheet>
  );
}
