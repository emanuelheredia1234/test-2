import { BellOff, BellRing, CircleAlert, CircleCheck, Send } from 'lucide-react';
import { useState } from 'react';
import type { AppSettings } from '../../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { hostOf } from '../../lib/format';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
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
        <WebhookTest saved={current} dirty={form.dirty} />
      </FormCard>
      <Card className="p-4 sm:p-5">
        <SectionHeading title="When it sends one" description="Each message is JSON with a type, a title, details and a link back to this dashboard. It also carries a text field, so Slack and Discord show it as a message." />
        <ul className="mt-3 flex flex-col gap-1.5 pl-5 text-sm text-ink-2 [list-style:disc]">
          {SENDS.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

/** "Send a test": posts a labelled test message to the saved address and says what the webhook answered. */
function WebhookTest({ saved, dirty }: { saved: string | null; dirty: boolean }) {
  const [state, setState] = useState<{ busy: boolean; result: { ok: boolean; text: string } | null }>({ busy: false, result: null });
  const blocked = dirty
    ? 'Save your change first: the test goes to the saved address.'
    : !saved
      ? 'Save an address first, then send a test.'
      : null;
  const run = async () => {
    setState({ busy: true, result: null });
    try {
      const out = await api.settings.notifyTest();
      setState({ busy: false, result: { ok: out.ok, text: out.message } });
    } catch (err) {
      setState({ busy: false, result: { ok: false, text: errorMessage(err) } });
    }
  };
  return (
    <div className="flex flex-col gap-2 border-t border-line pt-3 sm:flex-row sm:items-start sm:gap-3">
      <Button
        size="sm"
        variant="secondary"
        icon={Send}
        loading={state.busy}
        disabled={Boolean(blocked)}
        aria-describedby="webhook-test-status"
        onClick={() => void run()}
        className="self-start"
      >
        Send a test
      </Button>
      <p id="webhook-test-status" aria-live="polite" className="min-w-0 flex-1 text-sm sm:pt-1.5">
        {state.result ? (
          <span className={state.result.ok ? 'inline-flex items-start gap-1.5 text-good' : 'inline-flex items-start gap-1.5 text-bad'}>
            {state.result.ok ? <CircleCheck className="mt-0.5 size-4 shrink-0" aria-hidden /> : <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />}
            <span className="min-w-0 break-words">{state.result.text}</span>
          </span>
        ) : (
          <span className="text-ink-3">{blocked ?? 'Sends a message marked as a test, so you can check that it arrives.'}</span>
        )}
      </p>
    </div>
  );
}
