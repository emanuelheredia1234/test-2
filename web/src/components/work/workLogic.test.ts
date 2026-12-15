import { describe, expect, it } from 'vitest';
import type { AgentEvent, RunStep, Task } from '../../../../shared/types';
import { taskPatch, validateTask, type TaskFormValues } from './TaskForm';
import {
  formatDuration,
  formatTokens,
  fromLocalInput,
  groupTasks,
  mergeSteps,
  nearestPreset,
  priorityLabel,
  runDuration,
  stepFromEvent,
  summarizeArgs,
  taskActions,
  toLocalInput,
  toolLabel,
  upsertRun,
  upsertTask,
} from './workLogic';

const NOW = Date.parse('2026-03-10T12:00:00.000Z');

function task(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    campaignId: 'cmp_1',
    title: `Task ${id}`,
    description: '',
    kind: 'other',
    status: 'todo',
    priority: 50,
    createdBy: 'agent',
    result: null,
    blockedReason: null,
    helpRequestId: null,
    notBefore: null,
    attempts: 0,
    createdAt: '2026-03-01T10:00:00.000Z',
    updatedAt: '2026-03-01T10:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    ...over,
  };
}

function step(index: number, live = false): RunStep {
  return {
    id: live ? `live-run_1-${index}` : `stp_${index}`,
    runId: 'run_1',
    index,
    note: `step ${index}${live ? ' (live)' : ''}`,
    actions: [],
    url: null,
    costUsd: live ? 0 : 0.01,
    createdAt: '2026-03-10T12:00:00.000Z',
  };
}

describe('priorities', () => {
  it('names priorities in plain words', () => {
    expect([100, 95, 90, 80, 70, 50, 40, 20, 0].map(priorityLabel)).toEqual([
      'Urgent',
      'Urgent',
      'Urgent',
      'High',
      'High',
      'Normal',
      'Normal',
      'Low',
      'Low',
    ]);
  });
  it('maps any stored priority to the nearest preset', () => {
    expect(nearestPreset(100)).toBe(95);
    expect(nearestPreset(75)).toBe(80);
    expect(nearestPreset(55)).toBe(50);
    expect(nearestPreset(0)).toBe(20);
  });
});

describe('groupTasks', () => {
  it('sorts the backlog into Now / Next / Waiting on you / Done', () => {
    const tasks = [
      task('low', { priority: 20 }),
      task('high', { priority: 80 }),
      task('old-high', { priority: 80, createdAt: '2026-02-01T00:00:00.000Z' }),
      task('later', { priority: 100, notBefore: '2026-03-11T00:00:00.000Z' }),
      task('soon', { priority: 10, notBefore: '2026-03-10T18:00:00.000Z' }),
      task('due', { priority: 30, notBefore: '2026-03-09T00:00:00.000Z' }),
      task('blocked', { status: 'blocked', blockedReason: 'Sign in' }),
      task('running', { status: 'in_progress' }),
      task('done-old', { status: 'done', finishedAt: '2026-03-01T00:00:00.000Z' }),
      task('failed-new', { status: 'failed', finishedAt: '2026-03-05T00:00:00.000Z' }),
      task('cancelled', { status: 'cancelled', updatedAt: '2026-03-03T00:00:00.000Z' }),
    ];
    const g = groupTasks(tasks, 'running', NOW);
    expect(g.now.map((t) => t.id)).toEqual(['running']);
    expect(g.next.map((t) => t.id)).toEqual(['old-high', 'high', 'due', 'low', 'soon', 'later']);
    expect(g.waiting.map((t) => t.id)).toEqual(['blocked']);
    expect(g.done.map((t) => t.id)).toEqual(['failed-new', 'cancelled', 'done-old']);
  });

  it('puts the agent’s current task first in Now even before the server marks it', () => {
    const g = groupTasks([task('a', { status: 'in_progress', priority: 90 }), task('b')], 'b', NOW);
    expect(g.now.map((t) => t.id)).toEqual(['b', 'a']);
    expect(g.next).toEqual([]);
  });
});

describe('upserts', () => {
  it('replaces tasks in place and appends new ones', () => {
    const list = [task('a'), task('b')];
    expect(upsertTask(list, task('b', { title: 'B2' })).map((t) => t.title)).toEqual(['Task a', 'B2']);
    expect(upsertTask(list, task('c')).map((t) => t.id)).toEqual(['a', 'b', 'c']);
  });
  it('keeps runs newest first', () => {
    const r = (id: string, startedAt: string) => ({ id, startedAt }) as Parameters<typeof upsertRun>[1];
    const list = upsertRun([r('a', '2026-03-01T00:00:00Z')], r('b', '2026-03-02T00:00:00Z'));
    expect(list.map((x) => x.id)).toEqual(['b', 'a']);
    expect(upsertRun(list, r('a', '2026-03-01T00:00:00Z')).map((x) => x.id)).toEqual(['b', 'a']);
  });
});

describe('durations and tokens', () => {
  it('formats durations compactly', () => {
    expect(formatDuration(42_000)).toBe('42 s');
    expect(formatDuration(3 * 60_000)).toBe('3 min');
    expect(formatDuration(72 * 60_000)).toBe('1 h 12 min');
    expect(formatDuration(2 * 3600_000)).toBe('2 h');
    expect(formatDuration(51 * 3600_000)).toBe('2 d 3 h');
    expect(formatDuration(-1)).toBe('—');
    expect(formatDuration(Number.NaN)).toBe('—');
  });
  it('measures finished and running runs', () => {
    expect(runDuration({ startedAt: '2026-03-10T11:00:00.000Z', endedAt: '2026-03-10T11:09:00.000Z' })).toBe(9 * 60_000);
    expect(runDuration({ startedAt: '2026-03-10T11:58:00.000Z', endedAt: null }, NOW)).toBe(2 * 60_000);
    expect(Number.isNaN(runDuration({ startedAt: 'nope', endedAt: null }, NOW))).toBe(true);
  });
  it('formats token counts', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(1900)).toBe('1.9k');
    expect(formatTokens(30_400)).toBe('30k');
    expect(formatTokens(2_500_000)).toBe('2.5M');
  });
});

describe('steps', () => {
  it('summarises tool arguments as short text', () => {
    const long = 'x'.repeat(300);
    const pairs = summarizeArgs({ url: 'https://example.com', text: long, empty: '', nothing: null, list: ['a', 'b'], obj: { k: 1 }, dy: 600, read_only: true }, 50);
    expect(pairs[0]).toEqual(['url', 'https://example.com']);
    expect(pairs[1]?.[1]).toHaveLength(50);
    expect(pairs[1]?.[1].endsWith('…')).toBe(true);
    expect(pairs.map(([k]) => k)).toEqual(['url', 'text', 'list', 'obj', 'dy', 'read only']);
    expect(pairs.find(([k]) => k === 'list')?.[1]).toBe('a, b');
    expect(pairs.find(([k]) => k === 'obj')?.[1]).toBe('{"k":1}');
    expect(summarizeArgs(null)).toEqual([]);
  });

  it('labels tools as words', () => {
    expect(toolLabel('read_page')).toBe('read page');
    expect(toolLabel('')).toBe('action');
  });

  it('turns a live step event into a step', () => {
    const ev: AgentEvent = {
      id: 9,
      ts: '2026-03-10T12:00:00.000Z',
      type: 'step',
      level: 'info',
      campaignId: 'cmp_1',
      runId: 'run_1',
      title: 'Clicked Comment',
      data: { runId: 'run_1', index: 3, note: 'Post the reply', url: 'https://reddit.com', actions: [{ tool: 'click', args: {}, ok: true, result: 'Done' }] },
    };
    expect(stepFromEvent(ev)).toMatchObject({ id: 'live-run_1-3', runId: 'run_1', index: 3, note: 'Post the reply', url: 'https://reddit.com' });
    expect(stepFromEvent(ev)?.actions).toHaveLength(1);
    expect(stepFromEvent({ ...ev, data: { ...ev.data, actions: 'nope', note: 5 } })).toMatchObject({ actions: [], note: 'Clicked Comment' });
    expect(stepFromEvent({ ...ev, type: 'run.started' })).toBeNull();
    expect(stepFromEvent({ ...ev, data: { runId: 'run_1' } })).toBeNull();
  });

  it('merges stored and live steps by index, stored steps winning', () => {
    const merged = mergeSteps([step(1), step(2)], [step(3, true), step(2, true)]);
    expect(merged.map((s) => s.id)).toEqual(['stp_1', 'stp_2', 'live-run_1-3']);
    const refreshed = mergeSteps(merged, [step(3)]);
    expect(refreshed.map((s) => s.id)).toEqual(['stp_1', 'stp_2', 'stp_3']);
  });
});

describe('datetime-local', () => {
  it('round-trips through the browser time zone', () => {
    const iso = '2026-03-10T09:30:00.000Z';
    expect(fromLocalInput(toLocalInput(iso))).toBe(iso);
    expect(toLocalInput(null)).toBe('');
    expect(toLocalInput('garbage')).toBe('');
    expect(fromLocalInput('')).toBeNull();
    expect(fromLocalInput('nonsense')).toBeNull();
  });
});

describe('taskActions', () => {
  it('offers the actions that make sense for each state', () => {
    expect(taskActions({ status: 'todo' }, false)).toEqual({ retry: false, cancel: true, top: true, stopRun: false, edit: true });
    expect(taskActions({ status: 'blocked' }, false)).toEqual({ retry: true, cancel: true, top: false, stopRun: false, edit: true });
    expect(taskActions({ status: 'in_progress' }, true)).toEqual({ retry: false, cancel: false, top: false, stopRun: true, edit: false });
    expect(taskActions({ status: 'in_progress' }, false).stopRun).toBe(false);
    expect(taskActions({ status: 'failed' }, false).retry).toBe(true);
    expect(taskActions({ status: 'done' }, false).cancel).toBe(false);
  });
});

describe('task form', () => {
  it('validates title and instructions', () => {
    expect(validateTask({ title: '  ', description: '' }).title).toMatch(/title/);
    expect(validateTask({ title: 'x'.repeat(201), description: '' }).title).toMatch(/200/);
    expect(validateTask({ title: 'Fine', description: 'y'.repeat(10_001) }).description).toMatch(/10,000/);
    expect(validateTask({ title: 'Fine', description: '' })).toEqual({ title: null, description: null });
  });

  it('sends only the fields that changed', () => {
    const before = task('a', { title: 'Write post', description: 'Old', priority: 50, kind: 'content' });
    const same: TaskFormValues = { title: ' Write post ', description: 'Old', kind: 'content', priority: 50, notBefore: null };
    expect(taskPatch(before, same)).toEqual({});
    expect(taskPatch(before, { ...same, priority: 95, notBefore: '2026-03-11T00:00:00.000Z' })).toEqual({
      priority: 95,
      notBefore: '2026-03-11T00:00:00.000Z',
    });
    expect(taskPatch({ ...before, notBefore: '2026-03-11T00:00:00.000Z' }, same)).toEqual({ notBefore: null });
  });
});
