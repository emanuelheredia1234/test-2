import type { SettingsStore } from '../settings';
import { createLogger } from './log';
import { errorMessage } from './misc';
import { safeFetch } from './net';

const log = createLogger('notify');

export interface OwnerNotification {
  /** 'help' (the agent needs the owner), 'lead', 'sale', 'report', 'error'. */
  type: 'help' | 'lead' | 'sale' | 'report' | 'error';
  title: string;
  detail?: string;
  /** Link into the dashboard, if any. */
  url?: string;
  data?: Record<string, unknown>;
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
  const line = [n.title, n.detail, n.url].filter(Boolean).join('\n').slice(0, 1800);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await safeFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...n, text: line, content: line, ts: new Date().toISOString() }),
      signal: controller.signal,
    });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) log.warn(`webhook answered ${res.status}`);
  } catch (err) {
    log.warn(`webhook failed: ${errorMessage(err)}`);
  } finally {
    clearTimeout(timer);
  }
}
