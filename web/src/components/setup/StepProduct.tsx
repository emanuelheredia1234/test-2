import { ArrowLeft, ArrowRight } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '../../lib/api';
import { useAppState } from '../../lib/appState';
import { hostOf } from '../../lib/format';
import { normalizeWebUrl } from '../../lib/url';
import { Button } from '../ui/Button';
import { Field, TextArea, TextInput } from '../ui/Field';
import { FilePicker } from '../ui/FilePicker';
import { StepFrame } from './StepFrame';

interface Errors {
  source?: string;
  goal?: string;
  cta?: string;
  form?: string;
}

/** Step 3: what to sell — website and/or files, what a sale is, where buyers should end up. */
export function StepProduct({ onNext, onBack }: { onNext: () => void; onBack?: () => void }) {
  const { state, refresh } = useAppState();
  const draft = state.campaigns.find((c) => c.status === 'draft') ?? null;
  const [name, setName] = useState(draft?.name ?? '');
  const [website, setWebsite] = useState(draft?.sourceUrl ?? '');
  const [files, setFiles] = useState<File[]>([]);
  const [goal, setGoal] = useState(draft?.goal ?? '');
  const [cta, setCta] = useState(draft?.ctaUrl ?? '');
  const [notes, setNotes] = useState(draft?.notes ?? '');
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const next: Errors = {};
    const sourceUrl = website.trim() ? normalizeWebUrl(website) : null;
    const ctaUrl = cta.trim() ? normalizeWebUrl(cta) : null;
    if (website.trim() && !sourceUrl) next.source = 'That does not look like a web address.';
    else if (!sourceUrl && files.length === 0 && !draft?.sourceUrl) next.source = 'Add your website or at least one file.';
    if (!goal.trim()) next.goal = 'Say what counts as a sale, in your own words.';
    if (cta.trim() && !ctaUrl) next.cta = 'That does not look like a web address.';
    setErrors(next);
    if (Object.keys(next).length) return;

    setBusy(true);
    try {
      const body = {
        name: name.trim() || hostOf(sourceUrl) || files[0]?.name.replace(/\.[^.]+$/, '') || 'My product',
        sourceUrl,
        goal: goal.trim(),
        ctaUrl,
        notes: notes.trim(),
      };
      const campaign = draft
        ? await api.campaigns.update(draft.id, body)
        : await api.campaigns.create({ ...body, status: 'draft' });
      if (files.length) await api.campaigns.uploadFiles(campaign.id, files);
      await refresh();
      onNext();
    } catch (err) {
      setErrors({ form: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <StepFrame
      step="product"
      title="What are you selling?"
      intro="Point the agent at your website and/or give it documents (price list, brochure, FAQ). It reads them to write its product brief and plan."
    >
      <form onSubmit={submit} className="flex flex-col gap-5 rounded-card border border-line bg-surface p-5 shadow-card" noValidate>
        <Field label="Website" optional={files.length > 0} error={errors.source} hint="The page that best describes what you sell.">
          {(p) => (
            <TextInput
              {...p}
              type="url"
              inputMode="url"
              autoComplete="url"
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
          {(p) => <TextInput {...p} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Spring yoga retreat" />}
        </Field>
        <Field
          label="What counts as a sale?"
          error={errors.goal}
          hint="In your words: “a booked demo call”, “someone buys the $49 course”, “a filled-in quote request”."
        >
          {(p) => <TextInput {...p} value={goal} onChange={(e) => setGoal(e.target.value)} />}
        </Field>
        <Field
          label="Where should buyers end up?"
          optional
          error={errors.cta}
          hint="Your checkout, booking or contact page. The agent sends interested people here."
        >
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
        {errors.form ? (
          <p role="alert" className="text-sm text-bad">
            {errors.form}
          </p>
        ) : null}
        <div className="flex gap-2">
          {onBack ? (
            <Button variant="ghost" icon={ArrowLeft} onClick={onBack} size="lg">
              Back
            </Button>
          ) : null}
          <Button type="submit" variant="primary" size="lg" iconRight={ArrowRight} loading={busy} className="flex-1">
            {busy && files.length ? 'Uploading…' : 'Continue'}
          </Button>
        </div>
      </form>
    </StepFrame>
  );
}
