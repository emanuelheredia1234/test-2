import type { AgentEvent, EventLevel } from '../shared/types';
import type { NewEvent, Repos } from './db/repos';
import { createLogger } from './util/log';

const log = createLogger('events');

/**
 * Activity feed. `emit` persists an event and fans it out to live subscribers (SSE stream, live view);
 * `ephemeral` only fans out (id 0) — used for high-frequency UI signals such as cursor moves and status ticks.
 * See the event type list on AgentEvent in shared/types.ts.
 */
export interface EventBus {
  emit(event: NewEvent): Promise<AgentEvent>;
  ephemeral(
    type: string,
    data: Record<string, unknown>,
    extra?: { title?: string; level?: EventLevel; campaignId?: string | null; runId?: string | null },
  ): void;
  subscribe(fn: (event: AgentEvent) => void): () => void;
}

export function createEventBus(repos: Pick<Repos, 'events'>): EventBus {
  const subscribers = new Set<(event: AgentEvent) => void>();
  let sincePrune = 0;

  const fanOut = (event: AgentEvent) => {
    for (const fn of subscribers) {
      try {
        fn(event);
      } catch (err) {
        log.warn('event subscriber failed', err);
      }
    }
  };

  return {
    async emit(input) {
      let event: AgentEvent;
      try {
        event = await repos.events.add(input);
        if (++sincePrune >= 500) {
          sincePrune = 0;
          void repos.events.prune(5000).catch(() => undefined);
        }
      } catch (err) {
        // Never let logging break the agent: fall back to an unsaved event.
        log.warn('could not persist event', err);
        event = {
          id: 0,
          ts: new Date().toISOString(),
          type: input.type,
          level: input.level ?? 'info',
          campaignId: input.campaignId ?? null,
          runId: input.runId ?? null,
          title: input.title,
          data: input.data ?? {},
        };
      }
      fanOut(event);
      return event;
    },
    ephemeral(type, data, extra = {}) {
      fanOut({
        id: 0,
        ts: new Date().toISOString(),
        type,
        level: extra.level ?? 'info',
        campaignId: extra.campaignId ?? null,
        runId: extra.runId ?? null,
        title: extra.title ?? '',
        data,
      });
    },
    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
  };
}
