import { useEffect, useState, type FormEvent } from 'react';
import type { AccountEntry, Campaign } from '../../../../shared/types';
import type { AccountInput } from '../../../../shared/api';
import { api, errorMessage } from '../../lib/api';
import { normalizeWebUrl } from '../../lib/url';
import { Button } from '../ui/Button';
import { Field, Select, TextArea, TextInput } from '../ui/Field';
import { PasswordInput } from '../ui/PasswordInput';
import { Sheet } from '../ui/Sheet';
import { ACCOUNT_STATUS_TEXT, normalizeDomain } from './logic';

interface Draft {
  site: string;
  label: string;
  username: string;
  password: string;
  loginUrl: string;
  notes: string;
  status: AccountEntry['status'];
  campaignId: string;
}

type Errors = Partial<Record<keyof Draft | 'form', string>>;

function toDraft(a: AccountEntry | null): Draft {
  return {
    site: a?.site ?? '',
    label: a?.label ?? '',
    username: a?.username ?? '',
    password: '',
    loginUrl: a?.loginUrl ?? '',
    notes: a?.notes ?? '',
    status: a?.status ?? 'active',
    campaignId: a?.campaignId ?? '',
  };
}

const STATUSES = Object.keys(ACCOUNT_STATUS_TEXT) as AccountEntry['status'][];

/** Add or edit one vault entry. The password is write-only: empty while editing means "keep the stored one". */
export function AccountSheet({
  open,
  account,
  campaigns,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** null = add a new account. */
  account: AccountEntry | null;
  campaigns: readonly Campaign[];
  onClose: () => void;
  onSaved: (account: AccountEntry) => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => toDraft(account));
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft(toDraft(account));
      setErrors({});
    }
  }, [open, account]);

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    if (errors[key]) setErrors((e) => ({ ...e, [key]: undefined }));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const found: Errors = {};
    const site = normalizeDomain(draft.site);
    if (!site) found.site = 'Use the site’s domain, e.g. facebook.com';
    if (!draft.username.trim()) found.username = 'Add the user name or e-mail used to sign in.';
    const loginUrl = draft.loginUrl.trim() ? normalizeWebUrl(draft.loginUrl) : null;
    if (draft.loginUrl.trim() && !loginUrl) found.loginUrl = 'That does not look like a web address.';
    setErrors(found);
    if (Object.keys(found).length || !site) return;
    const body: AccountInput = {
      site,
      label: draft.label.trim() || site,
      username: draft.username.trim(),
      loginUrl,
      notes: draft.notes.trim(),
      status: draft.status,
      campaignId: draft.campaignId || null,
    };
    if (draft.password) body.password = draft.password;
    setBusy(true);
    try {
      const saved = account ? await api.accounts.update(account.id, body) : await api.accounts.create(body);
      setDraft((d) => ({ ...d, password: '' }));
      onSaved(saved);
    } catch (err) {
      setErrors({ form: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  const formId = 'account-form';
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={account ? `Edit ${account.label || account.site}` : 'Add an account'}
      footer={
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="primary" loading={busy}>
            {account ? 'Save account' : 'Add account'}
          </Button>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="flex flex-col gap-4">
        <Field label="Site" error={errors.site} hint="The site’s domain, e.g. instagram.com">
          {(p) => (
            <TextInput
              {...p}
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder="instagram.com"
              value={draft.site}
              onChange={(e) => set('site', e.target.value)}
            />
          )}
        </Field>
        <Field label="Name in the list" optional hint="E.g. “Instagram (shop)” when you have two accounts on one site.">
          {(p) => <TextInput {...p} maxLength={200} value={draft.label} onChange={(e) => set('label', e.target.value)} />}
        </Field>
        <Field label="User name or e-mail" error={errors.username}>
          {(p) => (
            <TextInput
              {...p}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              maxLength={320}
              value={draft.username}
              onChange={(e) => set('username', e.target.value)}
            />
          )}
        </Field>
        <Field
          label="Password"
          optional={Boolean(account)}
          hint={
            account?.hasPassword
              ? 'Leave empty to keep the stored password.'
              : 'Stored encrypted on the server. The agent types it into the login form; the AI model never sees it.'
          }
        >
          {(p) => (
            <PasswordInput
              {...p}
              name="vault-password"
              autoComplete="new-password"
              maxLength={500}
              value={draft.password}
              onChange={(e) => set('password', e.target.value)}
            />
          )}
        </Field>
        <Field label="Login page" optional error={errors.loginUrl}>
          {(p) => (
            <TextInput
              {...p}
              type="url"
              inputMode="url"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="https://www.instagram.com/accounts/login/"
              value={draft.loginUrl}
              onChange={(e) => set('loginUrl', e.target.value)}
            />
          )}
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Status">
            {(p) => (
              <Select {...p} value={draft.status} onChange={(e) => set('status', e.target.value as AccountEntry['status'])}>
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {ACCOUNT_STATUS_TEXT[s]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Used for">
            {(p) => (
              <Select {...p} value={draft.campaignId} onChange={(e) => set('campaignId', e.target.value)}>
                <option value="">Every product</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>
        <Field label="Notes" optional hint="Security questions, 2-step setup, rules for this account.">
          {(p) => <TextArea {...p} rows={3} maxLength={5000} value={draft.notes} onChange={(e) => set('notes', e.target.value)} />}
        </Field>
        {errors.form ? (
          <p role="alert" className="text-sm text-bad">
            {errors.form}
          </p>
        ) : null}
      </form>
    </Sheet>
  );
}
