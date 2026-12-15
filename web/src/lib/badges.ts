import { useEffect, useState } from 'react';
import { useLive } from './live';

const CHAT_SEEN_KEY = 'rm.chat.seen';
const listeners = new Set<() => void>();

function readSeen(): string {
  try {
    return localStorage.getItem(CHAT_SEEN_KEY) ?? '';
  } catch {
    return '';
  }
}

/** Mark the conversation as read up to `iso` (called while the chat is open). */
export function markChatSeen(iso: string): void {
  if (iso <= readSeen()) return;
  try {
    localStorage.setItem(CHAT_SEEN_KEY, iso);
  } catch {
    // storage blocked
  }
  for (const fn of listeners) fn();
}

/** Agent replies that arrived (through the live feed) after the owner last looked at the chat. */
export function useUnreadChat(): number {
  const events = useLive((s) => s.events);
  const [seen, setSeen] = useState(readSeen);
  useEffect(() => {
    const fn = () => setSeen(readSeen());
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  let n = 0;
  for (const e of events) {
    if (e.type !== 'message') continue;
    const message = e.data.message as { role?: string; createdAt?: string } | undefined;
    if (message?.role === 'agent' && (message.createdAt ?? e.ts) > seen) n++;
  }
  return seen ? n : 0;
}
