import type { SettingsStore } from '../settings';
import { createLogger } from './log';
import { errorMessage } from './misc';
import { safeFetch, UnsafeUrlError, type UrlPolicy } from './net';

const log = createLogger('notify');

export interface OwnerNotification {
  /** 'help' (the agent needs the owner), 'lead', 'sale', 'report', 'error', 'test' (Settings → Send a test). */
  type: 'help' | 'lead' | 'sale' | 'report' | 'error' | 'test';
  title: string;
  detail?: string;
  /** Link into the dashboard, if any. */
  url?: string;
  data?: Record<string, unknown>;
}

/** Slack mrkdwn: `<!channel>`, `<@U123>` and `<url|label>` all start with "<"; escaping & < > makes them plain text. */
const slackText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Discord markdown: backslash-escape the characters of links, formatting, quotes and headings. */
const discordText = (s: string): string => s.replace(/[\\*_~`|>#[\]()<@]/g, '\\$&');

/**
 * Webhook body: the notification itself plus `text` (Slack) and `content` (Discord) renderings. Titles and details
 * can carry visitor input (lead names, messages), so they are escaped for each chat format, and Discord is told not
 * to resolve any mention: a visitor cannot ping @channel/@everyone or plant a disguised link. The dashboard URL
 * stays a real link.
 */
export function webhookBody(n: OwnerNotification, ts = new Date()): Record<string, unknown> {
  const lines = (escape: (s: string) => string) =>
    [n.title, n.detail].filter(Boolean).map((s) => escape(s!)).concat(n.url ? [n.url] : []).join('\n').slice(0, 1800);
  return { ...n, text: lines(slackText), content: lines(discordText), allowed_mentions: { parse: [] }, ts: ts.toISOString() };
}

export interface DeliveryResult {
  ok: boolean;
  /** HTTP status the webhook answered, null when it could not be reached. */
  status: number | null;
  /** What happened, in a plain sentence for the owner. Never contains the webhook address. */
  message: string;
}

/** Webhook addresses are credentials (Slack and Discord put the secret in the path): keep them out of messages. */
function withoutAddresses(text: string): string {
  return text.replace(/\b(?:https?|wss?):\/\/\S+/gi, 'the webhook address');
}

const sentence = (text: string): string => {
  const t = text.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
};

/**
 * POST one notification to `url` through the outbound-request guard (safeFetch: public addresses only, checked on
 * every redirect) and report the outcome. Never throws; gives up after `timeoutMs`.
 */
export async function deliverNotification(
  url: string,
  n: OwnerNotification,
  opts: { timeoutMs?: number; /** Tests only: name resolution and allowed hosts of the guard. */ policy?: UrlPolicy } = {},
): Promise<DeliveryResult> {
  const timeoutMs = opts.timeoutMs ?? 8000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await safeFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(webhookBody(n)),
      signal: controller.signal,
      policy: opts.policy,
    });
    await res.body?.cancel().catch(() => undefined);
    const code = `HTTP ${res.status}${res.statusText ? ` ${withoutAddresses(res.statusText).slice(0, 60)}` : ''}`;
    if (res.ok) return { ok: true, status: res.status, message: `The webhook accepted the message (${code}).` };
    return {
      ok: false,
      status: res.status,
      message:
        res.status >= 300 && res.status < 400
          ? `The webhook answered with a redirect (${code}) that could not be followed. Check the address.`
          : `The webhook refused the message (${code}). Check that the address is still valid.`,
    };
  } catch (err) {
    if (controller.signal.aborted) {
      const secs = Math.max(1, Math.round(timeoutMs / 1000));
      return { ok: false, status: null, message: `The webhook did not answer within ${secs} ${secs === 1 ? 'second' : 'seconds'}.` };
    }
    if (err instanceof UnsafeUrlError) {
      return { ok: false, status: null, message: `Not sent: ${sentence(withoutAddresses(err.message))} Use a public https address.` };
    }
    const cause = err instanceof Error && err.cause ? errorMessage(err.cause) : '';
    const detail = withoutAddresses([errorMessage(err), cause].filter(Boolean).join(': ')).slice(0, 200);
    return { ok: false, status: null, message: `Could not reach the webhook (${detail}).` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POST a notification to the owner's webhook (Settings → notifyWebhookUrl), if one is configured.
 * The body carries `text` and `content` too, so Slack and Discord incoming webhooks render it as a message.
 * Never throws and never blocks the caller for more than a few seconds.
 */
export async function notifyOwner(settings: SettingsStore, n: OwnerNotification): Promise<void> {
  let url: string | null = null;
  try {
    url = (await settings.get()).notifyWebhookUrl;
  } catch {
    return;
  }
  if (!url) return;
  const result = await deliverNotification(url, n);
  if (!result.ok) log.warn(`webhook failed: ${result.message}`);
}
