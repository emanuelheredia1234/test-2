import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../../shared/types';
import { eventView } from './agentView';
import { markdownToText } from './markdown';

const event = (e: Partial<AgentEvent>): AgentEvent =>
  ({ id: 1, type: 'info', level: 'info', title: '', campaignId: null, runId: null, data: {}, createdAt: '2026-12-16T10:00:00.000Z', ...e }) as AgentEvent;

describe('eventView on the real server’s events', () => {
  it('shows an agent message as plain text, not as "Message: **raw markdown**"', () => {
    const v = eventView(
      event({
        type: 'message',
        title: 'Message: Kickoff: I start with the **demo board**, then Murmur.',
        data: { message: { id: 'msg_1', role: 'agent', content: 'Kickoff: I start with the **demo board**, then Murmur.' } },
      }),
    );
    expect(v.title).toBe('The agent replied');
    expect(v.detail).toBe('Kickoff: I start with the demo board, then Murmur.');
  });

  it('keeps a title that is not the message itself', () => {
    const v = eventView(event({ type: 'message', title: 'The agent replied in chat', data: { message: { role: 'agent', content: 'Hi' } } }));
    expect(v.title).toBe('The agent replied in chat');
  });

  it('does not repeat the tool list under a step that has no note', () => {
    const plain = eventView(event({ type: 'step', title: 'update_strategy, add_task, message_owner', data: { actions: [{ tool: 'update_strategy' }, { tool: 'add_task' }, { tool: 'message_owner' }] } }));
    expect(plain.detail).toBeNull();
    const noted = eventView(event({ type: 'step', title: 'Open the demo board', data: { actions: [{ tool: 'navigate' }] } }));
    expect(noted).toMatchObject({ title: 'Open the demo board', detail: 'navigate' });
    // A step taken while the browser shows its blank page links nowhere (the feed showed a bare link icon).
    expect(eventView(event({ type: 'step', title: 'finish', data: { actions: [{ tool: 'finish' }], url: 'about:blank' } })).url).toBeNull();
    expect(eventView(event({ type: 'step', title: 'x', data: { url: 'https://example.com/a' } })).url).toBe('https://example.com/a');
  });

  it('markdownToText drops emphasis markers without leaving gaps', () => {
    expect(markdownToText('I start with the **demo board**, then `Murmur`.')).toBe('I start with the demo board, then Murmur.');
  });
});
