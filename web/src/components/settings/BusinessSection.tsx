import type { AppSettings, BusinessIdentity } from '../../../../shared/types';
import { isEmail, normalizeWebUrl } from '../../lib/url';
import { Field, TextArea, TextInput } from '../ui/Field';
import { FormCard } from './FormCard';
import { useSettingsForm } from './useSettingsForm';

/** Business identity: who the agent works for, used when it signs up for services or signs messages. */
export function BusinessSection({ settings }: { settings: AppSettings }) {
  const form = useSettingsForm<BusinessIdentity>(settings, {
    pick: (s) => s.business,
    validate: (d) => ({
      businessName: d.businessName.trim() ? undefined : 'Add the name the agent should use for your business.',
      email: isEmail(d.email) ? undefined : 'Add an e-mail address the agent may use.',
      website: !d.website.trim() || normalizeWebUrl(d.website) ? undefined : 'That does not look like a web address.',
    }),
    toPatch: (d) => ({
      business: {
        ownerName: d.ownerName.trim(),
        businessName: d.businessName.trim(),
        email: d.email.trim(),
        phone: d.phone.trim(),
        website: d.website.trim() ? (normalizeWebUrl(d.website) ?? d.website.trim()) : '',
        address: d.address.trim(),
        notes: d.notes.trim(),
      },
    }),
    success: 'Business details saved',
  });
  const { draft, set, errors } = form;

  return (
    <FormCard
      id="business"
      title="Who it works for"
      description="The agent always acts as your real business. It uses these details when it signs up for services, fills in forms or signs a message."
      dirty={form.dirty}
      saving={form.saving}
      error={form.error}
      onSubmit={() => void form.submit()}
      onDiscard={form.discard}
    >
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label="Business name" error={errors.businessName}>
          {(p) => (
            <TextInput {...p} autoComplete="organization" maxLength={200} value={draft.businessName} onChange={(e) => set('businessName', e.target.value)} />
          )}
        </Field>
        <Field label="Your name" optional hint="Used to sign messages when a person's name fits better.">
          {(p) => <TextInput {...p} autoComplete="name" maxLength={200} value={draft.ownerName} onChange={(e) => set('ownerName', e.target.value)} />}
        </Field>
        <Field label="Contact e-mail it may use" error={errors.email} hint="For sign-ups and replies. Use an address you check.">
          {(p) => (
            <TextInput
              {...p}
              type="email"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="off"
              spellCheck={false}
              maxLength={200}
              value={draft.email}
              onChange={(e) => set('email', e.target.value)}
            />
          )}
        </Field>
        <Field label="Phone" optional hint="Only given out where a form requires one.">
          {(p) => (
            <TextInput {...p} type="tel" inputMode="tel" autoComplete="tel" maxLength={60} value={draft.phone} onChange={(e) => set('phone', e.target.value)} />
          )}
        </Field>
        <Field label="Business website" optional error={errors.website}>
          {(p) => (
            <TextInput
              {...p}
              type="url"
              inputMode="url"
              autoComplete="url"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="yourbusiness.com"
              maxLength={300}
              value={draft.website}
              onChange={(e) => set('website', e.target.value)}
            />
          )}
        </Field>
        <Field label="Address" optional hint="For directories and invoices that ask for one.">
          {(p) => (
            <TextInput {...p} autoComplete="street-address" maxLength={400} value={draft.address} onChange={(e) => set('address', e.target.value)} />
          )}
        </Field>
      </div>
      <Field
        label="Facts it must know"
        optional
        hint="Legal name, VAT number, social handles, and anything it must never say or promise."
      >
        {(p) => <TextArea {...p} rows={4} maxLength={4000} value={draft.notes} onChange={(e) => set('notes', e.target.value)} />}
      </Field>
    </FormCard>
  );
}
