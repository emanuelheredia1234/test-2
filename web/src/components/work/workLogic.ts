import {
  Ban,
  CircleCheck,
  CircleDashed,
  CircleX,
  Hand,
  LoaderCircle,
  PauseCircle,
  Play,
  Square,
  type LucideIcon,
} from 'lucide-react';
import type { AgentEvent, Run, RunKind, RunStatus, RunStep, StepAction, Task, TaskKind, TaskStatus } from '../../../../shared/types';
import type { Tone } from '../../lib/tone';

export interface StatusView {
  label: string;
  tone: Tone;
  icon: LucideIcon;
}

/** Task status: colour always paired with its icon and word. Same tones as runs and the activity feed. */
export const TASK_STATUS_VIEW: Record<TaskStatus, StatusView> = {
  todo: { label: 'To do', tone: 'neutral', icon: CircleDashed },
  in_progress: { label: 'Working on it', tone: 'accent', icon: Play },
  blocked: { label: 'Waiting on you', tone: 'warn', icon: Hand },
  done: { label: 'Done', tone: 'good', icon: CircleCheck },
  failed: { label: 'Failed', tone: 'bad', icon: CircleX },
  cancelled: { label: 'Cancelled', tone: 'neutral', icon: Ban },
};

export const RUN_STATUS_VIEW: Record<RunStatus, StatusView> = {
  running: { label: 'Running', tone: 'accent', icon: LoaderCircle },
  completed: { label: 'Completed', tone: 'good', icon: CircleCheck },
  failed: { label: 'Failed', tone: 'bad', icon: CircleX },
  stopped: { label: 'Stopped', tone: 'neutral', icon: Square },
  blocked: { label: 'Waiting on you', tone: 'warn', icon: Hand },
  interrupted: { label: 'Interrupted', tone: 'neutral', icon: PauseCircle },
};

export function taskStatusView(status: string): StatusView {
  return TASK_STATUS_VIEW[status as TaskStatus] ?? TASK_STATUS_VIEW.todo;
}
export function runStatusView(status: string): StatusView {
  return RUN_STATUS_VIEW[status as RunStatus] ?? RUN_STATUS_VIEW.completed;
}

export const RUN_KIND_LABEL: Record<RunKind, string> = {
  onboard: 'Onboarding',
  task: 'Task',
  learn: 'Learning',
  review: 'Review',
  chat: 'Chat reply',
};

export const TASK_KIND_LABEL: Record<TaskKind, string> = {
  setup: 'Setup',
  research: 'Research',
  content: 'Content',
  publish: 'Publishing',
  outreach: 'Outreach',
  engage: 'Engagement',
  analysis: 'Analysis',
  learning: 'Learning',
  maintenance: 'Maintenance',
  other: 'Other',
};

// ───────────────────────────── priority

export const PRIORITY_PRESETS = [
  { value: 95, label: 'Urgent' },
  { value: 80, label: 'High' },
  { value: 50, label: 'Normal' },
  { value: 20, label: 'Low' },
] as const;

export function priorityLabel(p: number): string {
  if (p >= 90) return 'Urgent';
  if (p >= 70) return 'High';
  if (p >= 40) return 'Normal';
  return 'Low';
}

/** Nearest preset for a stored priority, so the form shows the closest choice. */
export function nearestPreset(p: number): number {
  return PRIORITY_PRESETS.reduce((best, x) => (Math.abs(x.value - p) < Math.abs(best - p) ? x.value : best), 50 as number);
}

// ───────────────────────────── grouping

export interface TaskGroups {
  /** In progress (or the agent's current task). */
  now: Task[];
  /** To do, in the order the agent will pick them: runnable by priority, then scheduled by start time. */
  next: Task[];
  /** Blocked on the owner. */
  waiting: Task[];
  /** Done, failed or cancelled, most recent first. */
  done: Task[];
}

export function isScheduled(task: Pick<Task, 'notBefore'>, now: number): boolean {
  if (!task.notBefore) return false;
  const t = Date.parse(task.notBefore);
  return Number.isFinite(t) && t > now;
}

const finishedAt = (t: Task) => t.finishedAt ?? t.updatedAt;

export function groupTasks(tasks: readonly Task[], currentTaskId: string | null, now: number = Date.now()): TaskGroups {
  const groups: TaskGroups = { now: [], next: [], waiting: [], done: [] };
  for (const t of tasks) {
    if (t.id === currentTaskId || t.status === 'in_progress') groups.now.push(t);
    else if (t.status === 'blocked') groups.waiting.push(t);
    else if (t.status === 'todo') groups.next.push(t);
    else groups.done.push(t);
  }
  groups.now.sort((a, b) => (a.id === currentTaskId ? -1 : b.id === currentTaskId ? 1 : b.priority - a.priority));
  groups.next.sort((a, b) => {
    const sa = isScheduled(a, now);
    const sb = isScheduled(b, now);
    if (sa !== sb) return sa ? 1 : -1;
    if (sa && sb) return Date.parse(a.notBefore ?? '') - Date.parse(b.notBefore ?? '');
    return b.priority - a.priority || a.createdAt.localeCompare(b.createdAt);
  });
  groups.waiting.sort((a, b) => b.priority - a.priority);
  groups.done.sort((a, b) => finishedAt(b).localeCompare(finishedAt(a)));
  return groups;
}

export function upsertTask(list: readonly Task[], task: Task): Task[] {
  const i = list.findIndex((t) => t.id === task.id);
  if (i === -1) return [...list, task];
  const next = [...list];
  next[i] = task;
  return next;
}

export function upsertRun(list: readonly Run[], run: Run): Run[] {
  const rest = list.filter((r) => r.id !== run.id);
  return [run, ...rest].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

// ───────────────────────────── durations

/** "42 s", "3 min", "1 h 12 min", "2 d 3 h". */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

export function runDuration(run: Pick<Run, 'startedAt' | 'endedAt'>, now: number = Date.now()): number {
  const start = Date.parse(run.startedAt);
  const end = run.endedAt ? Date.parse(run.endedAt) : now;
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : Number.NaN;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

// ───────────────────────────── steps

function shortValue(v: unknown, max: number): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') {
    const one = v.replace(/\s+/g, ' ').trim();
    return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) {
    const inner = v.map((x) => shortValue(x, 40)).filter(Boolean).join(', ');
    return shortValue(inner, max);
  }
  let json = '';
  try {
    json = JSON.stringify(v);
  } catch {
    json = String(v);
  }
  return shortValue(json, max);
}

/** A tool call's arguments as readable "key: value" pairs (strings shortened, empty values dropped). */
export function summarizeArgs(args: Record<string, unknown> | null | undefined, max = 120): [string, string][] {
  if (!args || typeof args !== 'object') return [];
  const out: [string, string][] = [];
  for (const [key, value] of Object.entries(args)) {
    const text = shortValue(value, max);
    if (!text) continue;
    out.push([key.replace(/_/g, ' '), text]);
  }
  return out;
}

/** Tool names read better as words: "read_page" → "read page". */
export function toolLabel(tool: string): string {
  return (tool || 'action').replace(/[_-]+/g, ' ');
}

function isActions(v: unknown): v is StepAction[] {
  return Array.isArray(v) && v.every((a) => typeof a === 'object' && a !== null && typeof (a as StepAction).tool === 'string');
}

/** A `step` event from the live stream as a RunStep (cost is not in the event; the next fetch fills it in). */
export function stepFromEvent(ev: AgentEvent): RunStep | null {
  if (ev.type !== 'step') return null;
  const d = ev.data ?? {};
  const runId = typeof d.runId === 'string' ? d.runId : ev.runId;
  const index = typeof d.index === 'number' ? d.index : null;
  if (!runId || index === null) return null;
  return {
    id: `live-${runId}-${index}`,
    runId,
    index,
    note: typeof d.note === 'string' ? d.note : ev.title,
    actions: isActions(d.actions) ? d.actions : [],
    url: typeof d.url === 'string' ? d.url : null,
    costUsd: 0,
    createdAt: ev.ts,
  };
}

/** Steps unique by index, in order; a stored step replaces a live one with the same index. */
export function mergeSteps(current: readonly RunStep[], incoming: readonly RunStep[]): RunStep[] {
  const byIndex = new Map<number, RunStep>();
  for (const s of current) byIndex.set(s.index, s);
  for (const s of incoming) {
    const have = byIndex.get(s.index);
    if (!have || have.id.startsWith('live-') || !s.id.startsWith('live-')) byIndex.set(s.index, s);
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

/** datetime-local value ("2026-03-01T09:30") ↔ ISO, in the browser's time zone. */
export function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function fromLocalInput(value: string): string | null {
  if (!value.trim()) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** What the owner can do with a task in its current state (the API allows any status change). */
export function taskActions(task: Pick<Task, 'status'>, isCurrent: boolean): {
  retry: boolean;
  cancel: boolean;
  top: boolean;
  stopRun: boolean;
  edit: boolean;
} {
  const s = task.status;
  return {
    retry: s === 'failed' || s === 'cancelled' || s === 'done' || s === 'blocked',
    cancel: s === 'todo' || s === 'blocked',
    top: s === 'todo',
    stopRun: isCurrent && s === 'in_progress',
    edit: s !== 'in_progress',
  };
}
