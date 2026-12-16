import { CircleAlert, CircleCheck, ExternalLink, KeyRound } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import type { ProviderId, ProviderStatus } from '../../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { useAsyncAction } from '../../lib/hooks';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { PasswordInput } from '../ui/PasswordInput';

export const KEY_PAGES: Record<ProviderId, string> = {
  anthropic: 'https://console.anthropic.com/settings/keys',
  openai: 'https://platform.openai.com/api-keys',
  google: 'https://aistudio.google.com/apikey',
};

/**
 * One AI provider: connection status, add/replace/remove its API key. The server validates a key by listing
 * models before it is stored, so a bad key comes back as an inline error.
 */
export function ProviderKeyCard({
  provider,
  onChange,
  recommended,
  note,
  footer,
}: {
  provider: ProviderStatus;
  onChange: (next: ProviderStatus) => void;
  recommended?: boolean;
  /** One line about how this provider is used now (Settings: which source pays). */
  note?: string;
  /** Extra content at the bottom of the card (Settings adds a key test there). */
  footer?: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const remove = useAsyncAction(() => api.providers.removeKey(provider.id), { errorPrefix: 'Could not remove the key' });
  const showForm = !provider.configured || editing;
  const inputId = `key-${provider.id}`;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = key.trim();
    if (!trimmed) {
      setError('Paste the API key first.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const next = await api.providers.setKey(provider.id, trimmed);
      onChange(next);
      setKey('');
      setEditing(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="grid size-9 place-items-center rounded-full bg-surface-2 text-ink-2">
            <KeyRound className="size-4.5" aria-hidden />
          </span>
          <div>
            <p className="font-semibold leading-tight">{provider.label}</p>
            {recommended ? <p className="text-xs text-ink-3">Recommended for driving the browser</p> : null}
            {note ? <p className="text-xs text-ink-2">{note}</p> : null}
          </div>
        </div>
        {provider.configured ? (
          <Badge tone="good" icon={CircleCheck}>
            {provider.source === 'env' ? 'From server secret' : `Connected ····${provider.keyHint ?? ''}`}
          </Badge>
        ) : (
          <Badge>Not connected</Badge>
        )}
      </div>

      {provider.lastError ? (
        <p className="flex items-start gap-1.5 text-sm text-bad">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          {provider.lastError}
        </p>
      ) : null}

      {showForm ? (
        <form onSubmit={save} className="flex flex-col gap-2" noValidate>
          <label htmlFor={inputId} className="text-sm font-medium">
            API key
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="min-w-0 flex-1">
              <PasswordInput
                id={inputId}
                name={`${provider.id}-api-key`}
                secretName="API key"
                autoComplete="off"
                placeholder="Paste your key"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `${inputId}-error` : undefined}
              />
            </div>
            <div className="flex gap-2">
              <Button type="submit" variant="primary" loading={saving} className="flex-1 sm:flex-none">
                {saving ? 'Checking…' : 'Save key'}
              </Button>
              {editing ? (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setEditing(false);
                    setError(null);
                    setKey('');
                  }}
                >
                  Cancel
                </Button>
              ) : null}
            </div>
          </div>
          {error ? (
            <p id={`${inputId}-error`} role="alert" className="text-sm text-bad">
              {error}
            </p>
          ) : null}
          <a
            href={KEY_PAGES[provider.id]}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-9 w-fit items-center gap-1 text-sm font-medium text-accent underline-offset-2 hover:underline pointer-coarse:min-h-11"
          >
            Get a key from {provider.label.replace(/\s*\(.*\)$/, '')}
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </form>
      ) : provider.source === 'app' && confirmRemove ? (
        <div role="group" aria-label="Confirm removal" className="flex flex-col gap-2 rounded-control bg-bad-soft p-3">
          <p className="text-sm text-ink">
            Remove the {provider.label} key? The agent stops using {provider.label.replace(/\s*\(.*\)$/, '')} until you add a key again.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="danger"
              loading={remove.busy}
              autoFocus
              onClick={async () => {
                const next = await remove.run();
                setConfirmRemove(false);
                if (next) onChange(next);
              }}
            >
              Remove key
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(false)} disabled={remove.busy}>
              Keep it
            </Button>
          </div>
        </div>
      ) : provider.source === 'app' ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => setEditing(true)}>
            Replace key
          </Button>
          <Button size="sm" variant="danger" onClick={() => setConfirmRemove(true)}>
            Remove
          </Button>
        </div>
      ) : null}
      {footer}
    </div>
  );
}
