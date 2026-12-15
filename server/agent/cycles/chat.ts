import type { Campaign, ChatMessage } from '../../../shared/types';
import { truncate } from '../../util/misc';
import { CHAT_GROUPS, CHAT_STEPS, type CycleEnv, emitLog, MINUTE_MS, oneLine, stamp } from './env';

/** Conversation shown to a chat run. */
const HISTORY = 12;
const MAX_MESSAGE_CHARS = 1500;
/** Chat runs that ended without reading the messages are retried this often before the agent gives up. */
const MAX_CHAT_FAILURES = 3;

/** Answer the owner's unseen messages for one campaign. */
export async function runChat(env: CycleEnv, campaign: Campaign, unseen: ChatMessage[]): Promise<void> {
  const { deps } = env;
  const mine = unseen.filter((m) => m.campaignId === null || m.campaignId === campaign.id);
  if (mine.length === 0) return;
  const history = await deps.repos.messages.list({ campaignId: campaign.id, limit: HISTORY });
  const report = await env.runAgent({
    campaign,
    task: null,
    kind: 'chat',
    title: 'Reply to the owner',
    objective: chatObjective(history, new Set(mine.map((m) => m.id))),
    toolGroups: CHAT_GROUPS,
    maxSteps: CHAT_STEPS,
  });

  // The loop marks messages seen once it stores a step. Still unseen = the run never got that far.
  const key = mine[0]!.id;
  const ids = new Set(mine.map((m) => m.id));
  const still = (await deps.repos.messages.unseenByAgent()).filter((m) => ids.has(m.id));
  if (still.length === 0) {
    env.memo.chatFailures.delete(key);
    env.memo.clearCooldown('chat');
    return;
  }
  if (report.aborted === 'owner') {
    // The owner stopped the reply on purpose: do not start it again.
    await deps.repos.messages.markSeen(still.map((m) => m.id));
    env.memo.chatFailures.delete(key);
    return;
  }
  if (report.aborted === 'disabled' || report.aborted === 'shutdown' || report.result.outcome === 'budget') return;

  const failures = (env.memo.chatFailures.get(key) ?? 0) + 1;
  if (failures < MAX_CHAT_FAILURES) {
    env.memo.chatFailures.set(key, failures);
    env.memo.setCooldown('chat', env.now().getTime() + 2 * MINUTE_MS * failures);
    return;
  }
  env.memo.chatFailures.delete(key);
  env.memo.clearCooldown('chat');
  await deps.repos.messages.markSeen(still.map((m) => m.id));
  const reason = truncate(oneLine(report.result.summary), 300);
  const message = await deps.repos.messages.add({
    campaignId: campaign.id,
    role: 'agent',
    content: `Sorry, I could not process your last message after ${MAX_CHAT_FAILURES} attempts (${reason}). Please send it again in a little while.`,
  });
  await deps.bus.emit({ type: 'message', level: 'warn', campaignId: campaign.id, title: 'Message: could not answer the owner', data: { message } });
  await emitLog(deps, 'Gave up answering an owner message after repeated failures', 'error', campaign.id, { reason });
}

export function chatObjective(history: ChatMessage[], unseen: Set<string>): string {
  const lines = history.map((m) => {
    const who = m.role === 'owner' ? `owner${unseen.has(m.id) ? ' (NEW)' : ''}` : 'you';
    return `[${stamp(m.createdAt)}] ${who}: ${truncate(m.content.trim(), MAX_MESSAGE_CHARS)}`;
  });
  return [
    'The owner wrote to you. Answer the newest message(s), marked NEW in the conversation below.',
    '- A question: answer it from what you know; look things up first when needed (recall, list_tasks, get_metrics, list_leads, list_landing_pages).',
    '- An instruction or preference: act on it with tools before you answer: add_task or update_task for work, update_strategy for a change of direction, save_memory (kind fact) for a lasting preference. Do not start long work here; put it in the backlog.',
    "- Then reply in plain text without a tool call: brief, concrete, in the owner's language. That reply is sent to the owner and ends the run.",
    '',
    '## Conversation (oldest first)',
    ...(lines.length ? lines : ['(no messages)']),
  ].join('\n');
}
