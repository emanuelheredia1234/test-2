import { BellOff, BellRing } from 'lucide-react';
import type { AppSettings } from '../../../../shared/types';
import { hostOf } from '../../lib/format';
import { Badge } from '../ui/Badge';
import { Card } from '../ui/Card';
import { Field, TextInput } from '../ui/Field';
import { FormCard, SectionHeading } from './FormCard';
import { useSettingsForm } from './useSettingsForm';

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' && Boolean(url.hostname);
  } catch {
    return false;
  }
}

const SENDS = [
  'It needs you: a sign-in, a code, an approval or a question',
  'A new lead fills in a form',
  'A sale is recorded',
  'It sends you a report',
];

/** Notifications: the owner's webhook for "needs you", new leads and sales. */
export function NotificationsSection({ settings }: { settings: AppSettings }) {
  const form = useSettingsForm<{ url: string }>(settings, {
    pick: (s) => ({ url: s.notifyWebhookUrl ?? '' }),
    validate: (d) => ({
      url: !d.url.trim() || isHttpsUrl(d.url) ? undefined : 'Use a full https:// address, e.g. https://hooks.zapier.com/…',
    }),
    toPatch: (d) => ({ notifyWebhookUrl: d.url.trim() || null }),
    success: 'Notification address saved',
  });
  const current = settings.notifyWebhookUrl;
  return (
    <div className="flex flex-col gap-4">
      <FormCard
        id="webhook"
        title="Webhook"
        description="Rainmaker posts a small JSON message to this address. Connect it to Zapier, Make, Slack, ntfy or your own server to get a phone notification."
        dirty={form.dirty}
        saving={form.saving}
        error={form.error}
        onSubmit={() => void form.submit()}
        onDiscard={form.discard}
      >
        <div aria-live="polite">
          {current ? (
            <Badge tone="good" icon={BellRing}>
              On · sends to {hostOf(current)}
            </Badge>
          ) : (
            <Badge icon={BellOff}>Off · nothing is sent</Badge>
          )}
        </div>
        <Field
          label="Webhook address"
          optional
          error={form.errors.url}
          hint="Leave empty to turn notifications off."
        >
          {(p) => (
            <TextInput
              {...p}
              type="url"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder="https://hooks.example.com/rainmaker"
              maxLength={500}
              value={form.draft.url}
              onChange={(e) => form.set('url', e.target.value)}
            />
          )}
        </Field>
      </FormCard>
      <Card className="p-4 sm:p-5">
        <SectionHeading title="When it sends one" description="Each message is JSON with a type, a title, details and a link back to this dashboard. It also carries a text field, so Slack and Discord show it as a message." />
        <ul className="mt-3 flex flex-col gap-1.5 pl-5 text-sm text-ink-2 [list-style:disc]">
          {SENDS.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
        <p className="mt-3 text-sm text-ink-3">
          There is no test button yet: to check the address, save it and watch for the next request for help or new lead.
        </p>
      </Card>
    </div>
  );
}
