import { useEffect, useState, type FormEvent } from 'react';
import type { Campaign } from '../../../../../shared/types';
import { api, errorMessage } from '../../../lib/api';
import { hostOf } from '../../../lib/format';
import { normalizeWebUrl } from '../../../lib/url';
import { Button } from '../../ui/Button';
import { Field, TextArea, TextInput } from '../../ui/Field';
import { FilePicker } from '../../ui/FilePicker';
import { Sheet } from '../../ui/Sheet';
import { Switch } from '../../ui/Switch';

interface Errors {
  source?: string;
  goal?: string;
  cta?: string;
  form?: string;
}

/** Add another product to sell: the same questions as the first-run wizard's product step. */
export function AddProductSheet({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (campaign: Campaign) => void;
}) {
  const [name, setName] = useState('');
  const [website, setWebsite] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [goal, setGoal] = useState('');
  const [cta, setCta] = useState('');
  const [notes, setNotes] = useState('');
  const [start, setStart] = useState(true);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setWebsite('');
    setFiles([]);
    setGoal('');
    setCta('');
    setNotes('');
    setStart(true);
    setErrors({});
  }, [open]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const next: Errors = {};
    const sourceUrl = website.trim() ? normalizeWebUrl(website) : null;
    const ctaUrl = cta.trim() ? normalizeWebUrl(cta) : null;
    if (website.trim() && !sourceUrl) next.source = 'That does not look like a web address.';
    else if (!sourceUrl && files.length === 0) next.source = 'Add your website or at least one file.';
    if (!goal.trim()) next.goal = 'Say what counts as a sale, in your own words.';
    if (cta.trim() && !ctaUrl) next.cta = 'That does not look like a web address.';
    setErrors(next);
    if (Object.keys(next).length) return;
    setBusy(true);
    try {
      // Created as a draft first so the agent does not start before the files are in.
      let campaign = await api.campaigns.create({
        name: name.trim() || hostOf(sourceUrl) || files[0]?.name.replace(/\.[^.]+$/, '') || 'My product',
        sourceUrl,
        goal: goal.trim(),
        ctaUrl,
        notes: notes.trim(),
        status: 'draft',
      });
      if (files.length) await api.campaigns.uploadFiles(campaign.id, files);
      if (start) campaign = await api.campaigns.update(campaign.id, { status: 'active' });
      onCreated(campaign);
    } catch (err) {
      setErrors({ form: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const formId = 'add-product-form';
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Add a product"
      footer={
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={busy}>
            {busy && files.length ? 'Uploading…' : 'Add product'}
          </Button>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="flex flex-col gap-4">
        <Field label="Website" optional={files.length > 0} error={errors.source} hint="The page that best describes what you sell.">
          {(p) => (
            <TextInput
              {...p}
              type="url"
              inputMode="url"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="yourbusiness.com"
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
            />
          )}
        </Field>
        <div className="flex flex-col gap-1.5">
          <p className="text-sm font-medium">
            Files <span className="font-normal text-ink-3">(optional if you gave a website)</span>
          </p>
          <FilePicker files={files} onChange={setFiles} />
        </div>
        <Field label="Product name" optional hint="Leave empty to use your website's name.">
          {(p) => <TextInput {...p} maxLength={200} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Spring yoga retreat" />}
        </Field>
        <Field
          label="What counts as a sale?"
          error={errors.goal}
          hint="In your words: “a booked demo call”, “someone buys the $49 course”, “a filled-in quote request”."
        >
          {(p) => <TextInput {...p} maxLength={2000} value={goal} onChange={(e) => setGoal(e.target.value)} />}
        </Field>
        <Field label="Where should buyers end up?" optional error={errors.cta} hint="Your checkout, booking or contact page.">
          {(p) => (
            <TextInput
              {...p}
              type="url"
              inputMode="url"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="yourbusiness.com/book"
              value={cta}
              onChange={(e) => setCta(e.target.value)}
            />
          )}
        </Field>
        <Field label="Anything it must know?" optional hint="Offers, things it must never say, who your best customers are.">
          {(p) => <TextArea {...p} rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />}
        </Field>
        <Switch
          checked={start}
          onChange={setStart}
          label="Start selling it now"
          description="Off keeps it as a draft until you press Start."
          className="w-full justify-between"
        />
        {errors.form ? (
          <p role="alert" className="text-sm text-bad">
            {errors.form}
          </p>
        ) : null}
      </form>
    </Sheet>
  );
}
