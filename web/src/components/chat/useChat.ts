import { useCallback, useRef, useState } from 'react';
import type { ChatMessage } from '../../../../shared/types';
import { api } from '../../lib/api';
import { useResource } from '../../lib/hooks';
import { useLiveEvent } from '../../lib/live';

export type ChatItem = ChatMessage & { pending?: 'sending' | 'failed' };

const LIMIT = 100;

/** Inserts/replaces a message, keeping chronological order (oldest first) and unique ids. */
export function upsertMessage(list: readonly ChatItem[], msg: ChatItem): ChatItem[] {
  const without = list.filter((m) => m.id !== msg.id);
  // A confirmed owner message replaces the oldest optimistic copy with the same text.
  if (msg.role === 'owner' && !msg.pending) {
    const i = without.findIndex((m) => m.pending && m.role === 'owner' && m.content === msg.content);
    if (i >= 0) without.splice(i, 1);
  }
  const next = [...without, msg];
  next.sort((a, b) => (a.pending ? 1 : 0) - (b.pending ? 1 : 0) || a.createdAt.localeCompare(b.createdAt));
  return next;
}

/**
 * The conversation for the focused product: history from /api/messages, live `message` events, and optimistic
 * sending with retry.
 */
export function useChat(campaignId: string | null, scoped: boolean) {
  const key = `messages:${scoped ? (campaignId ?? 'none') : 'all'}`;
  const res = useResource<ChatItem[]>(key, (signal) =>
    api.messages.list(scoped && campaignId ? { campaignId, limit: LIMIT } : { limit: LIMIT }, signal),
  );
  const { mutate } = res;
  const tmp = useRef(0);
  const [lastArrival, setLastArrival] = useState<string | null>(null);

  useLiveEvent(['message'], (ev) => {
    const msg = ev.data.message as ChatMessage | undefined;
    if (!msg?.id || typeof msg.content !== 'string') return;
    if (scoped && msg.campaignId !== campaignId && msg.campaignId !== null) return;
    mutate((list) => upsertMessage(list ?? [], msg));
    if (msg.role === 'agent') setLastArrival(msg.id);
  });

  const deliver = useCallback(
    async (item: ChatItem) => {
      mutate((list) => upsertMessage(list ?? [], { ...item, pending: 'sending' }));
      try {
        const saved = await api.messages.send({ campaignId: item.campaignId, content: item.content });
        mutate((list) => upsertMessage((list ?? []).filter((m) => m.id !== item.id), saved));
        return true;
      } catch {
        mutate((list) => upsertMessage(list ?? [], { ...item, pending: 'failed' }));
        return false;
      }
    },
    [mutate],
  );

  const send = useCallback(
    (content: string) => {
      const item: ChatItem = {
        id: `local-${Date.now()}-${++tmp.current}`,
        campaignId,
        role: 'owner',
        content,
        createdAt: new Date().toISOString(),
        pending: 'sending',
      };
      return deliver(item);
    },
    [campaignId, deliver],
  );

  const discard = useCallback((id: string) => mutate((list) => (list ?? []).filter((m) => m.id !== id)), [mutate]);

  return { ...res, send, retry: deliver, discard, lastArrival };
}
