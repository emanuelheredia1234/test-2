import { ArrowDown } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChatBlocker, Thinking } from '../components/chat/ChatStatus';
import { ChatEmpty } from '../components/chat/ChatEmpty';
import { Composer } from '../components/chat/Composer';
import { MessageBubble } from '../components/chat/MessageBubble';
import { useChat, type ChatItem } from '../components/chat/useChat';
import { Banner } from '../components/ui/Banner';
import { Button } from '../components/ui/Button';
import { PageHeader } from '../components/ui/PageHeader';
import { LoadingRegion, Skeleton } from '../components/ui/Skeleton';
import { errorMessage } from '../lib/api';
import { useAppState } from '../lib/appState';
import { markChatSeen } from '../lib/badges';
import { cx } from '../lib/cx';
import { formatDayLabel } from '../lib/format';
import { useDocumentVisible, useMediaQuery, useStoredState, useVisualViewport } from '../lib/hooks';
import { useLive } from '../lib/live';

const NEAR_BOTTOM_PX = 160;

function isNearBottom(): boolean {
  return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - NEAR_BOTTOM_PX;
}

function scrollToEnd(smooth: boolean): void {
  window.scrollTo({ top: document.documentElement.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

function groupByDay(messages: readonly ChatItem[]): { label: string; items: ChatItem[] }[] {
  const now = new Date();
  const out: { label: string; items: ChatItem[] }[] = [];
  for (const m of messages) {
    const label = formatDayLabel(m.createdAt, now);
    const last = out[out.length - 1];
    if (last?.label === label) last.items.push(m);
    else out.push({ label, items: [m] });
  }
  return out;
}

/** Chat: the conversation with the agent (markdown replies, optimistic send, live updates over SSE). */
export function ChatPage() {
  const { state, campaign } = useAppState();
  const scoped = state.campaigns.length > 1;
  const chat = useChat(campaign?.id ?? null, scoped);
  const agent = useLive((s) => s.agent);
  const [draft, setDraft] = useStoredState('rm.chat.draft', '');
  const visible = useDocumentVisible();
  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const vv = useVisualViewport();
  const keyboardOpen = vv.bottomInset > 80;
  const [newBelow, setNewBelow] = useState(false);
  const nearBottom = useRef(true);
  const jumped = useRef(false);

  const messages = chat.data;
  const groups = useMemo(() => groupByDay(messages ?? []), [messages]);
  const last = messages?.[messages.length - 1];
  const latestAt = messages?.reduce((max, m) => (!m.pending && m.createdAt > max ? m.createdAt : max), '') ?? '';
  const replying = agent?.phase === 'working' && agent.currentRun?.kind === 'chat';
  const canReply = !!agent && agent.enabled && agent.phase !== 'no_provider' && agent.phase !== 'budget_exhausted';
  const awaiting = !replying && canReply && last?.role === 'owner' && !last.pending;

  useEffect(() => {
    const onScroll = () => {
      nearBottom.current = isNearBottom();
      if (nearBottom.current) setNewBelow(false);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // First paint with data: start at the latest message (after the shell's scroll-to-top on navigation).
  useEffect(() => {
    if (jumped.current || !messages) return;
    jumped.current = true;
    const id = requestAnimationFrame(() => scrollToEnd(false));
    return () => cancelAnimationFrame(id);
  }, [messages]);

  // Follow new messages when already at the end or when the owner just sent one; otherwise offer a jump.
  const count = messages?.length ?? 0;
  const lastId = last?.id;
  const lastMine = last?.role === 'owner';
  useEffect(() => {
    if (!jumped.current || !lastId) return;
    if (nearBottom.current || lastMine) {
      const id = requestAnimationFrame(() => scrollToEnd(!reduceMotion));
      return () => cancelAnimationFrame(id);
    }
    setNewBelow(true);
  }, [count, lastId, lastMine, reduceMotion]);

  useEffect(() => {
    if (replying && nearBottom.current) requestAnimationFrame(() => scrollToEnd(!reduceMotion));
  }, [replying, reduceMotion]);

  useEffect(() => {
    if (visible && latestAt) markChatSeen(latestAt);
  }, [visible, latestAt]);

  const subtitle = scoped && campaign ? `About ${campaign.name}` : 'Direction, questions and reports between you and the agent.';

  return (
    <div className="flex min-h-[calc(100dvh-8rem-2px-env(safe-area-inset-top)-env(safe-area-inset-bottom))] flex-col lg:min-h-[calc(100dvh-2rem)]">
      <h1 className="sr-only lg:hidden">Chat</h1>
      <div className="mx-auto mb-4 hidden w-full max-w-3xl lg:block">
        <PageHeader title="Chat" subtitle={subtitle} />
      </div>
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-3">
        <ChatBlocker agent={agent} />
        {chat.loading ? (
          <LoadingRegion label="Loading messages">
            <div className="flex flex-col gap-4 py-4">
              <Skeleton className="h-16 w-3/4 rounded-[1.1rem]" />
              <Skeleton className="ml-auto h-10 w-1/2 rounded-[1.1rem]" />
              <Skeleton className="h-24 w-4/5 rounded-[1.1rem]" />
            </div>
          </LoadingRegion>
        ) : chat.error && !messages ? (
          <Banner
            tone="bad"
            title="Could not load the conversation"
            actions={
              <Button size="sm" onClick={() => void chat.reload()}>
                Try again
              </Button>
            }
          >
            {errorMessage(chat.error)}
          </Banner>
        ) : messages && messages.length === 0 ? (
          <ChatEmpty onPick={setDraft} />
        ) : (
          <section role="log" aria-label="Conversation" aria-relevant="additions">
            {count >= 100 ? <p className="pb-2 text-center text-xs text-ink-3">Showing the latest 100 messages</p> : null}
            <div className="flex flex-col gap-3 pb-2">
              {groups.map((g) => (
                <section key={g.label} aria-label={g.label} className="flex flex-col gap-3">
                  <h2 className="flex items-center gap-3 py-1 text-xs font-medium text-ink-3 before:h-px before:flex-1 before:bg-line after:h-px after:flex-1 after:bg-line">
                    {g.label}
                  </h2>
                  <ol className="flex flex-col gap-3">
                    {g.items.map((m) => (
                      <MessageBubble key={m.id} message={m} onRetry={(item) => void chat.retry(item)} onDiscard={chat.discard} />
                    ))}
                  </ol>
                </section>
              ))}
              {replying ? (
                <ol>
                  <Thinking />
                </ol>
              ) : null}
            </div>
          </section>
        )}
        <p role="status" className={cx('text-center text-xs text-ink-3', !replying && !awaiting && 'sr-only')}>
          {replying ? 'The agent is writing a reply…' : awaiting ? 'Delivered. The agent reads new messages between steps.' : ''}
        </p>
      </div>

      <div
        className={cx(
          'sticky z-20 -mx-4 mt-3 border-t border-line bg-canvas/95 px-4 pb-3 pt-3 backdrop-blur supports-[backdrop-filter]:bg-canvas/85 sm:-mx-6 sm:px-6 lg:-mx-10 lg:border-t-0 lg:px-10 lg:pb-6',
          !keyboardOpen && 'bottom-[calc(3.5rem+1px+env(safe-area-inset-bottom))] lg:bottom-0',
        )}
        style={keyboardOpen ? { bottom: vv.bottomInset } : undefined}
      >
        <div className="relative mx-auto max-w-3xl">
          {newBelow ? (
            <button
              type="button"
              onClick={() => scrollToEnd(!reduceMotion)}
              className="absolute -top-14 left-1/2 inline-flex min-h-10 -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-surface px-4 text-sm font-medium text-ink shadow-pop"
            >
              <ArrowDown className="size-4" aria-hidden />
              New reply
            </button>
          ) : null}
          <Composer
            value={draft}
            onChange={setDraft}
            onSend={(text) => void chat.send(text)}
            placeholder={canReply || !agent ? 'Message the agent' : 'Leave a message for later'}
          />
        </div>
      </div>
    </div>
  );
}
