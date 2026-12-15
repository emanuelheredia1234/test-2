import { ExternalLink } from 'lucide-react';
import { useState } from 'react';
import type { Campaign } from '../../../../../shared/types';
import { api, errorMessage } from '../../../lib/api';
import { useAppState } from '../../../lib/appState';
import { toast } from '../../../lib/toast';
import { normalizeWebUrl } from '../../../lib/url';
import { Field, TextArea, TextInput } from '../../ui/Field';
import { FormCard } from '../FormCard';
import { useDraft } from '../useDraft';

interface Draft {
  name: string;
  website: string;
  goal: string;
  cta: string;
  notes: string;
}

type Errors = Partial<Record<keyof Draft, string>>;

function OpenLink({ href }: { href: string | null }) {
  const url = href ? normalizeWebUrl(href) : null;
  if (!url) return null;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex min-h-9 w-fit items-center gap-1 text-sm font-medium text-accent hover:underline pointer-coarse:min-h-11"
    >
      Open
      <ExternalLink className="size-3.5" aria-hidden />
      <span className="sr-only"> in a new tab</span>
    </a>
  );
}

/** The product's own words: name, website, goal ("what counts as a sale"), the buyer link and notes. */
export function BasicsCard({ campaign }: { campaign: Campaign }) {
  const { upsertCampaign } = useAppState();
  const source: Draft = {
    name: campaign.name,
    website: campaign.sourceUrl ?? '',
    goal: campaign.goal,
    cta: campaign.ctaUrl ?? '',
    notes: campaign.notes,
  };
  const { draft, set, dirty, reset } = useDraft(source);
  const [errors, setErrors] = useState<Errors>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    set(key, value);
    if (errors[key]) setErrors((e) => ({ ...e, [key]: undefined }));
  };

  const submit = async () => {
    const found: Errors = {};
    const sourceUrl = draft.website.trim() ? normalizeWebUrl(draft.website) : null;
    const ctaUrl = draft.cta.trim() ? normalizeWebUrl(draft.cta) : null;
    if (!draft.name.trim()) found.name = 'Give the product a name.';
    if (draft.website.trim() && !sourceUrl) found.website = 'That does not look like a web address.';
    if (!draft.goal.trim()) found.goal = 'Say what counts as a sale, in your own words.';
    if (draft.cta.trim() && !ctaUrl) found.cta = 'That does not look like a web address.';
    setErrors(found);
    setError(null);
    if (Object.keys(found).length) return;
    setSaving(true);
    try {
      const updated = await api.campaigns.update(campaign.id, {
        name: draft.name.trim(),
        sourceUrl,
        goal: draft.goal.trim(),
        ctaUrl,
        notes: draft.notes.trim(),
      });
      upsertCampaign(updated);
      reset({
        name: updated.name,
        website: updated.sourceUrl ?? '',
        goal: updated.goal,
        cta: updated.ctaUrl ?? '',
        notes: updated.notes,
      });
      toast.success(
        sourceUrl !== campaign.sourceUrl ? 'Saved. Use “Re-read my sources” so the agent reads the new website.' : 'Product saved',
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormCard
      id="product-basics"
      title="What it sells"
      description="The agent reads these before every task."
      dirty={dirty}
      saving={saving}
      error={error}
      onSubmit={() => void submit()}
      onDiscard={() => {
        reset();
        setErrors({});
        setError(null);
      }}
    >
      <Field label="Product name" error={errors.name}>
        {(p) => <TextInput {...p} maxLength={200} value={draft.name} onChange={(e) => update('name', e.target.value)} />}
      </Field>
      <div className="flex flex-col gap-1">
        <Field label="Website" optional error={errors.website} hint="The page that best describes what you sell.">
          {(p) => (
            <TextInput
              {...p}
              type="url"
              inputMode="url"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="yourbusiness.com"
              value={draft.website}
              onChange={(e) => update('website', e.target.value)}
            />
          )}
        </Field>
        {!dirty ? <OpenLink href={campaign.sourceUrl} /> : null}
      </div>
      <Field
        label="What counts as a sale?"
        error={errors.goal}
        hint="In your words: “a booked demo call”, “someone buys the $49 course”, “a filled-in quote request”."
      >
        {(p) => <TextInput {...p} maxLength={2000} value={draft.goal} onChange={(e) => update('goal', e.target.value)} />}
      </Field>
      <div className="flex flex-col gap-1">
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
              value={draft.cta}
              onChange={(e) => update('cta', e.target.value)}
            />
          )}
        </Field>
        {!dirty ? <OpenLink href={campaign.ctaUrl} /> : null}
      </div>
      <Field label="Anything it must know?" optional hint="Offers, things it must never say, who your best customers are.">
        {(p) => <TextArea {...p} rows={4} maxLength={20_000} value={draft.notes} onChange={(e) => update('notes', e.target.value)} />}
      </Field>
    </FormCard>
  );
}
