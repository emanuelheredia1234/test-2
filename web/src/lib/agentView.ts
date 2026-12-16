import {
  Activity,
  BadgeDollarSign,
  Brain,
  CircleAlert,
  CircleCheck,
  CircleX,
  Coffee,
  FileText,
  Hand,
  HandHelping,
  Info,
  KeyRound,
  ListTodo,
  LoaderCircle,
  MessageCircle,
  MousePointerClick,
  Package,
  Play,
  Power,
  ShieldCheck,
  TriangleAlert,
  UserPlus,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import type { AgentEvent, AgentPhase, HelpKind, Run, StepAction } from '../../../shared/types';
import { formatMoney } from './format';
import { markdownToText } from './markdown';
import type { Tone } from './tone';

export interface PhaseView {
  label: string;
  tone: Tone;
  icon: LucideIcon;
  /** The hero card's background wash for this phase. */
  wash: string;
}

export const PHASE_VIEW: Record<AgentPhase, PhaseView> = {
  working: { label: 'Working', tone: 'accent', icon: Activity, wash: 'bg-accent-soft' },
  starting: { label: 'Starting up', tone: 'info', icon: LoaderCircle, wash: 'bg-info-soft' },
  idle: { label: 'Between tasks', tone: 'neutral', icon: Coffee, wash: 'bg-surface' },
  waiting_human: { label: 'Waiting for you', tone: 'warn', icon: Hand, wash: 'bg-warn-soft' },
  budget_exhausted: { label: 'Budget reached', tone: 'warn', icon: Wallet, wash: 'bg-warn-soft' },
  no_provider: { label: 'Needs an AI key', tone: 'bad', icon: KeyRound, wash: 'bg-bad-soft' },
  no_campaign: { label: 'Nothing to sell yet', tone: 'warn', icon: Package, wash: 'bg-warn-soft' },
  stopped: { label: 'Switched off', tone: 'neutral', icon: Power, wash: 'bg-surface-2' },
  error: { label: 'Having trouble', tone: 'bad', icon: TriangleAlert, wash: 'bg-bad-soft' },
};

export function phaseView(phase: AgentPhase | undefined): PhaseView {
  return (phase && PHASE_VIEW[phase]) || PHASE_VIEW.idle;
}

export interface HelpKindView {
  label: string;
  icon: LucideIcon;
  /** The owner has to do something in the live browser (sign in, solve a check, pay). */
  needsBrowser: boolean;
}

export const HELP_KIND_VIEW: Record<HelpKind, HelpKindView> = {
  login: { label: 'Sign-in needed', icon: KeyRound, needsBrowser: true },
  captcha: { label: 'Human check', icon: ShieldCheck, needsBrowser: true },
  verification: { label: 'Verification', icon: ShieldCheck, needsBrowser: true },
  payment: { label: 'Payment', icon: Wallet, needsBrowser: true },
  approval: { label: 'Approval', icon: HandHelping, needsBrowser: false },
  question: { label: 'Question', icon: MessageCircle, needsBrowser: false },
  other: { label: 'Needs you', icon: Hand, needsBrowser: false },
};

export function helpKindView(kind: string): HelpKindView {
  return HELP_KIND_VIEW[kind as HelpKind] ?? HELP_KIND_VIEW.other;
}

export interface EventView {
  icon: LucideIcon;
  tone: Tone;
  title: string;
  detail: string | null;
  url: string | null;
}

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null;
}

const RUN_TONE: Record<Run['status'], Tone> = {
  running: 'accent',
  completed: 'good',
  failed: 'bad',
  stopped: 'neutral',
  blocked: 'warn',
  interrupted: 'neutral',
};

/** "navigate · click · type" from a step's actions; failed ones are marked. */
export function actionsSummary(actions: unknown): string | null {
  if (!Array.isArray(actions) || !actions.length) return null;
  return (actions as Partial<StepAction>[])
    .map((a) => `${a.tool ?? 'action'}${a.ok === false ? ' (failed)' : ''}`)
    .join(' · ');
}

function webUrl(v: unknown): string | null {
  const s = str(v);
  return s && /^https?:\/\//i.test(s) ? s : null;
}

/** How one activity-feed event is shown: icon, tone, a human title and an optional detail line. */
export function eventView(ev: AgentEvent): EventView {
  const d = ev.data ?? {};
  const levelTone: Tone = ev.level === 'error' ? 'bad' : ev.level === 'warn' ? 'warn' : ev.level === 'success' ? 'good' : 'neutral';
  const title = str(ev.title);
  switch (ev.type) {
    case 'step': {
      const stepTitle = title ?? str(d.note) ?? 'Took a step';
      const actions = actionsSummary(d.actions);
      // Without a note the server's title already is the list of tools ("finish"): do not repeat it below.
      const words = (s: string) => s.replace(/[\s,·]+/g, ' ').trim();
      return {
        icon: MousePointerClick,
        tone: levelTone === 'neutral' ? 'accent' : levelTone,
        title: stepTitle,
        detail: actions && words(actions) !== words(stepTitle) ? actions : null,
        // The browser's blank start page (about:blank) is no link to show.
        url: webUrl(d.url),
      };
    }
    case 'run.started': {
      const run = obj(d.run);
      return { icon: Play, tone: 'accent', title: title ?? `Started: ${str(run?.title) ?? 'a run'}`, detail: null, url: null };
    }
    case 'run.finished': {
      const run = obj(d.run);
      const status = (str(run?.status) ?? 'completed') as Run['status'];
      return {
        icon: status === 'completed' ? CircleCheck : status === 'failed' ? CircleX : status === 'blocked' ? Hand : Info,
        tone: RUN_TONE[status] ?? levelTone,
        title: title ?? `Finished: ${str(run?.title) ?? 'a run'}`,
        detail: str(run?.summary) ? markdownToText(String(run?.summary), 220) : str(run?.error),
        url: null,
      };
    }
    case 'task.updated': {
      const task = obj(d.task);
      return { icon: ListTodo, tone: levelTone, title: title ?? `Task: ${str(task?.title) ?? 'updated'}`, detail: null, url: null };
    }
    case 'help.created': {
      const help = obj(d.help);
      return { icon: Hand, tone: 'warn', title: title ?? str(help?.title) ?? 'Asked for your help', detail: null, url: str(help?.url) };
    }
    case 'help.resolved':
      return { icon: CircleCheck, tone: 'good', title: title ?? 'Help request closed', detail: null, url: null };
    case 'message': {
      const message = obj(d.message);
      const content = str(message?.content);
      const label = message?.role === 'owner' ? 'You sent a message' : 'The agent replied';
      return {
        icon: MessageCircle,
        tone: 'info',
        // The server's title is "Message: <the raw markdown>"; the text itself is the detail line, as plain text.
        title: title && !(content && /^Message:/.test(title)) ? title : label,
        detail: content ? markdownToText(content, 200) : null,
        url: null,
      };
    }
    case 'lead.created': {
      const lead = obj(d.lead);
      return { icon: UserPlus, tone: 'good', title: title ?? 'New lead', detail: str(lead?.source), url: null };
    }
    case 'conversion': {
      const c = obj(d.conversion);
      const amount = typeof c?.amount === 'number' ? formatMoney(c.amount, str(c.currency) ?? 'USD') : null;
      return { icon: BadgeDollarSign, tone: 'good', title: title ?? 'Sale recorded', detail: amount, url: null };
    }
    case 'memory.saved': {
      const m = obj(d.memory);
      return { icon: Brain, tone: 'info', title: title ?? `Learned: ${str(m?.title) ?? 'something new'}`, detail: str(m?.kind), url: null };
    }
    case 'page.saved': {
      const p = obj(d.page);
      return { icon: FileText, tone: 'info', title: title ?? `Saved page: ${str(p?.title) ?? 'landing page'}`, detail: null, url: str(p?.url) };
    }
    default:
      return {
        icon: ev.level === 'error' ? CircleAlert : ev.level === 'warn' ? TriangleAlert : Info,
        tone: levelTone,
        title: title ?? ev.type,
        detail: null,
        url: null,
      };
  }
}
