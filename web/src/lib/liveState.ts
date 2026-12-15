import type { AgentEvent, AgentStatus, BrowserStatus } from '../../../shared/types';

export type StreamState = 'idle' | 'connecting' | 'open' | 'reconnecting';

/** The agent's latest browser action (ephemeral `action` event); drives the cursor overlay. */
export interface AgentAction {
  tool: string;
  label: string;
  x: number | null;
  y: number | null;
  /** Client receive time (ms), used to fade the overlay. */
  at: number;
}

export interface LiveSnapshot {
  agent: AgentStatus | null;
  browser: BrowserStatus | null;
  /** Persisted events only (id > 0), newest first, capped. */
  events: readonly AgentEvent[];
  lastAction: AgentAction | null;
  stream: StreamState;
}

export const EVENT_CAP = 300;

export const EMPTY_LIVE: LiveSnapshot = {
  agent: null,
  browser: null,
  events: [],
  lastAction: null,
  stream: 'idle',
};

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isAgentStatus(v: unknown): v is AgentStatus {
  return isObject(v) && typeof v.phase === 'string' && typeof v.enabled === 'boolean';
}

export function isBrowserStatus(v: unknown): v is BrowserStatus {
  return isObject(v) && typeof v.control === 'string' && isObject(v.viewport) && Array.isArray(v.tabs);
}

/** Loose runtime check for anything arriving over the wire before it touches the store. */
export function isAgentEvent(v: unknown): v is AgentEvent {
  return (
    isObject(v) &&
    typeof v.id === 'number' &&
    typeof v.type === 'string' &&
    typeof v.ts === 'string' &&
    (v.data === undefined || isObject(v.data))
  );
}

/**
 * Union of persisted events, unique by id, newest first, at most `cap`. Returns `current` itself when nothing
 * changed so React subscribers do not re-render.
 */
export function mergeEvents(
  current: readonly AgentEvent[],
  incoming: readonly AgentEvent[],
  cap: number = EVENT_CAP,
): readonly AgentEvent[] {
  const fresh = incoming.filter((e) => e.id > 0);
  if (!fresh.length) return current;
  const newest = current[0]?.id ?? 0;
  // Fast path: one new live event on top.
  if (fresh.length === 1 && fresh[0].id > newest) return [fresh[0], ...current].slice(0, cap);
  const byId = new Map<number, AgentEvent>();
  for (const e of current) byId.set(e.id, e);
  let changed = false;
  for (const e of fresh) {
    if (!byId.has(e.id)) {
      byId.set(e.id, e);
      changed = true;
    }
  }
  if (!changed) return current;
  return [...byId.values()].sort((a, b) => b.id - a.id).slice(0, cap);
}

/** Folds one stream event into the snapshot (pure). */
export function applyEvent(state: LiveSnapshot, ev: AgentEvent, now: number = Date.now()): LiveSnapshot {
  const data = ev.data ?? {};
  switch (ev.type) {
    case 'agent.status':
      return isAgentStatus(data) ? { ...state, agent: data } : state;
    case 'browser':
      return isBrowserStatus(data) ? { ...state, browser: data } : state;
    case 'action':
      return {
        ...state,
        lastAction: {
          tool: typeof data.tool === 'string' ? data.tool : 'action',
          label: typeof data.label === 'string' ? data.label : '',
          x: typeof data.x === 'number' ? data.x : null,
          y: typeof data.y === 'number' ? data.y : null,
          at: now,
        },
      };
    default:
      break;
  }
  if (ev.id <= 0) return state;
  const events = mergeEvents(state.events, [ev]);
  if (events === state.events) return state;
  let agent = state.agent;
  // Keep the "needs you" badge right between two agent.status ticks.
  if (agent && ev.type === 'help.created') agent = { ...agent, openHelp: agent.openHelp + 1 };
  if (agent && ev.type === 'help.resolved') agent = { ...agent, openHelp: Math.max(0, agent.openHelp - 1) };
  return { ...state, events, agent };
}

/** The newest step note (from persisted `step` events), for "what it is doing now". */
export function latestStep(events: readonly AgentEvent[]): AgentEvent | null {
  return events.find((e) => e.type === 'step') ?? null;
}
