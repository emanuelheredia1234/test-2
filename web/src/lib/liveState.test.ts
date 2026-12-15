import { describe, expect, it } from 'vitest';
import { backoffDelay, DEFAULT_BACKOFF } from './backoff';
import { applyEvent, EMPTY_LIVE, isAgentEvent, latestStep, mergeEvents, type LiveSnapshot } from './liveState';
import { agentStatus, browserStatus, event } from './testFixtures';

describe('mergeEvents', () => {
  it('puts a new live event on top', () => {
    const current = [event(2), event(1)];
    expect(mergeEvents(current, [event(3)]).map((e) => e.id)).toEqual([3, 2, 1]);
  });

  it('de-duplicates by id and keeps newest first', () => {
    const current = [event(5), event(3)];
    const merged = mergeEvents(current, [event(4), event(3), event(6), event(1)]);
    expect(merged.map((e) => e.id)).toEqual([6, 5, 4, 3, 1]);
  });

  it('returns the same array when nothing is new, so subscribers do not re-render', () => {
    const current = [event(2), event(1)];
    expect(mergeEvents(current, [event(1), event(2)])).toBe(current);
    expect(mergeEvents(current, [event(0, 'action')])).toBe(current);
  });

  it('caps the list', () => {
    const many = Array.from({ length: 10 }, (_, i) => event(i + 1));
    expect(mergeEvents([], many, 4).map((e) => e.id)).toEqual([10, 9, 8, 7]);
  });
});

describe('applyEvent', () => {
  it('takes agent and browser status from ephemeral events without adding them to the feed', () => {
    const agent = agentStatus({ phase: 'idle' });
    let s = applyEvent(EMPTY_LIVE, { ...event(0, 'agent.status'), data: { ...agent } });
    expect(s.agent?.phase).toBe('idle');
    s = applyEvent(s, { ...event(0, 'browser'), data: { ...browserStatus({ control: 'human' }) } });
    expect(s.browser?.control).toBe('human');
    expect(s.events).toHaveLength(0);
  });

  it('ignores malformed status payloads', () => {
    expect(applyEvent(EMPTY_LIVE, event(0, 'agent.status', { phase: 3 }))).toBe(EMPTY_LIVE);
    expect(applyEvent(EMPTY_LIVE, event(0, 'browser', { control: 'agent' }))).toBe(EMPTY_LIVE);
  });

  it('records the agent cursor from action events', () => {
    const s = applyEvent(EMPTY_LIVE, event(0, 'action', { tool: 'click', label: 'Sign up', x: 10, y: 20 }), 1234);
    expect(s.lastAction).toEqual({ tool: 'click', label: 'Sign up', x: 10, y: 20, at: 1234 });
    const t = applyEvent(EMPTY_LIVE, event(0, 'action', { tool: 'type' }), 5);
    expect(t.lastAction).toMatchObject({ x: null, y: null, label: '' });
  });

  it('keeps the needs-you count right between status ticks', () => {
    let s: LiveSnapshot = { ...EMPTY_LIVE, agent: agentStatus({ openHelp: 1 }) };
    s = applyEvent(s, event(10, 'help.created'));
    expect(s.agent?.openHelp).toBe(2);
    s = applyEvent(s, event(11, 'help.resolved'));
    s = applyEvent(s, event(12, 'help.resolved'));
    s = applyEvent(s, event(13, 'help.resolved'));
    expect(s.agent?.openHelp).toBe(0);
    // A replayed event changes nothing.
    expect(applyEvent(s, event(13, 'help.resolved'))).toBe(s);
  });

  it('finds the latest step note', () => {
    const events = mergeEvents([], [event(1, 'step'), event(2, 'lead.created'), event(3, 'step')]);
    expect(latestStep(events)?.id).toBe(3);
    expect(latestStep([event(1, 'message')])).toBeNull();
  });
});

describe('isAgentEvent', () => {
  it('accepts well-formed events and rejects junk', () => {
    expect(isAgentEvent(event(1))).toBe(true);
    expect(isAgentEvent({ ...event(1), data: undefined })).toBe(true);
    expect(isAgentEvent({ id: '1', type: 'step', ts: 'x' })).toBe(false);
    expect(isAgentEvent({ ...event(1), data: [1] })).toBe(false);
    expect(isAgentEvent(null)).toBe(false);
  });
});

describe('backoffDelay', () => {
  const noJitter = { ...DEFAULT_BACKOFF, jitter: 0 };

  it('doubles from 0.5 s up to a 15 s cap', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 30].map((a) => backoffDelay(a, noJitter))).toEqual([
      500, 1000, 2000, 4000, 8000, 15000, 15000, 15000,
    ]);
  });

  it('jitters within ±20 %', () => {
    expect(backoffDelay(2, DEFAULT_BACKOFF, () => 0)).toBe(1600);
    expect(backoffDelay(2, DEFAULT_BACKOFF, () => 1)).toBe(2400);
  });
});
