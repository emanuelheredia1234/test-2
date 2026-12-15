import { useCallback, useEffect, useRef } from 'react';
import type { HelpRequest } from '../../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { useResource } from '../../lib/hooks';
import { useLiveEvent } from '../../lib/live';
import { toast } from '../../lib/toast';
import { SectionTitle } from '../ui/Card';
import { Skeleton } from '../ui/Skeleton';
import { HelpCard } from './HelpCard';

/** Keeps the open help requests current (initial load + live help.* events) with optimistic answers. */
export function useOpenHelp() {
  const res = useResource<HelpRequest[]>('help:open', (signal) => api.help.list({ status: 'open' }, signal), {
    refreshMs: 60_000,
  });
  const { mutate, reload } = res;
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useLiveEvent(['help.created', 'help.resolved'], (ev) => {
    const help = ev.data.help as HelpRequest | undefined;
    if (ev.type === 'help.created' && help?.id) {
      mutate((list) => (list?.some((h) => h.id === help.id) ? list : [help, ...(list ?? [])]));
    } else if (ev.type === 'help.resolved' && help?.id) {
      mutate((list) => (list ?? []).filter((h) => h.id !== help.id));
    } else {
      // Payload without the request: re-read, debounced.
      if (reloadTimer.current) clearTimeout(reloadTimer.current);
      reloadTimer.current = setTimeout(() => void reload(), 400);
    }
  });
  useEffect(() => () => {
    if (reloadTimer.current) clearTimeout(reloadTimer.current);
  }, []);

  const close = useCallback(
    async (help: HelpRequest, action: () => Promise<HelpRequest>, failure: string): Promise<boolean> => {
      mutate((list) => (list ?? []).filter((h) => h.id !== help.id));
      try {
        await action();
        return true;
      } catch (err) {
        mutate((list) => (list?.some((h) => h.id === help.id) ? list : [help, ...(list ?? [])]));
        toast.error(`${failure}: ${errorMessage(err)}`);
        return false;
      }
    },
    [mutate],
  );

  const resolve = useCallback(
    (help: HelpRequest, response: string) => close(help, () => api.help.resolve(help.id, response), 'Could not send your answer'),
    [close],
  );
  const dismiss = useCallback(
    (help: HelpRequest) => close(help, () => api.help.dismiss(help.id), 'Could not dismiss it'),
    [close],
  );

  return { ...res, resolve, dismiss };
}

/** "Needs you" — open help requests, answered inline. Hidden when nothing is waiting. */
export function NeedsYou() {
  const { data, loading, resolve, dismiss } = useOpenHelp();
  if (loading) {
    return (
      <section aria-label="Needs you" className="flex flex-col gap-2">
        <Skeleton className="h-5 w-28" />
        <Skeleton className="h-32 w-full rounded-card" />
      </section>
    );
  }
  if (!data?.length) return null;
  const sorted = [...data].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return (
    <section aria-labelledby="needs-you" className="flex flex-col gap-2">
      <SectionTitle id="needs-you" title="Needs you" count={sorted.length} />
      <div className="grid gap-3 md:grid-cols-2">
        {sorted.map((h) => (
          <HelpCard key={h.id} help={h} onResolve={resolve} onDismiss={dismiss} />
        ))}
      </div>
    </section>
  );
}
