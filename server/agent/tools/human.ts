import type { HelpKind, HelpRequest } from '../../../shared/types';
import { notifyOwner } from '../../util/notify';
import { sleep } from '../../util/misc';
import type { AgentTool, ToolContext, ToolOutcome } from '../types';
import { bool, clip, currentStep, defineTool, fail, ok, params, str, strList } from './shared';

/** How long ask_owner / request_spend wait for an answer in place. Mutable so tests can shorten the window. */
export const helpWait = { pollMs: 2000, timeoutMs: 10 * 60_000 };

/** Help kinds that need the owner's hands on the live browser; the run waits for them by default. */
const WAIT_KINDS: HelpKind[] = ['login', 'captcha', 'verification', 'payment'];
const HELP_KINDS: HelpKind[] = ['login', 'captcha', 'verification', 'approval', 'question', 'payment', 'other'];

/** An owner reply that approves what was asked ("Approve", "yes", "ok, go ahead"...). */
export function isApproval(response: string | null): boolean {
  if (!response) return false;
  const r = response.trim().toLowerCase();
  if (/^(no|nope|don'?t|do not|decline|declined|reject|rejected|deny|denied|stop|cancel)\b/.test(r)) return false;
  return /^(approve|approved|yes|yep|yeah|y|ok|okay|sure|go|go ahead|do it|confirm|confirmed|accept|accepted|fine|agreed|lgtm)\b/.test(r) || r.startsWith('\u{1F44D}');
}

export interface HelpAsk {
  kind: HelpKind;
  title: string;
  detail: string;
  options: string[];
  wait: boolean;
}

export type HelpOutcome =
  | { status: 'resolved' | 'dismissed'; help: HelpRequest }
  | { status: 'parked' | 'timeout'; help: HelpRequest };

/** Create a help request (event + owner notification) and optionally wait in place for the answer. */
export async function requestHelp(ctx: ToolContext, ask: HelpAsk): Promise<HelpOutcome> {
  const { repos, bus, browser, settings } = ctx.deps;
  const status = browser.status();
  const url = status.running && status.url && /^https?:/i.test(status.url) ? status.url : null;
  const help = await repos.help.create({
    campaignId: ctx.campaign.id,
    runId: ctx.run.id,
    taskId: ctx.task?.id ?? null,
    kind: ask.kind,
    title: ask.title,
    detail: ask.detail,
    url,
    options: ask.options,
  });
  await bus.emit({ type: 'help.created', level: 'warn', campaignId: ctx.campaign.id, runId: ctx.run.id, title: `Needs you: ${help.title}`, data: { help } });
  void notifyOwner(settings, { type: 'help', title: `Needs you: ${help.title}`, detail: help.detail, url: ctx.deps.publicBaseUrl(), data: { helpId: help.id, kind: help.kind } });
  if (!ask.wait) return { status: 'parked', help };

  const deadline = Date.now() + helpWait.timeoutMs;
  while (Date.now() < deadline) {
    await sleep(Math.min(helpWait.pollMs, Math.max(0, deadline - Date.now())), ctx.signal);
    const current = await repos.help.get(help.id);
    if (!current) break;
    if (current.status === 'resolved' || current.status === 'dismissed') return { status: current.status, help: current };
  }
  return { status: 'timeout', help };
}

/** The finish outcome used when a run has to wait for the owner outside the run. */
export function parkedOutcome(help: HelpRequest, timedOut: boolean): ToolOutcome {
  const why = timedOut ? `No answer within ${Math.round(helpWait.timeoutMs / 60_000)} minutes` : 'Asked the owner';
  return ok(`${why}; help request [${help.id}] stays open. The run ends here and the task resumes once the owner answers.`, {
    finish: { status: 'blocked', summary: `Waiting for the owner: ${help.title}`, helpRequestId: help.id },
  });
}

const askOwner = defineTool<{ kind: HelpKind; title: string; detail: string; options?: string[]; wait_here?: boolean }>({
  name: 'ask_owner',
  group: 'human',
  description: [
    'Ask the owner for something only they can do or decide. They get a notification and answer in the dashboard.',
    'Kinds: login (sign in to a site in the live browser), captcha (a CAPTCHA or "are you human" check), verification (2FA code, e-mail or phone confirmation), payment (card details or a purchase above your allowance), approval (permission for a specific action; describe exactly what you will publish/send/create and where), question (a fact or decision you cannot find or should not guess), other.',
    'wait_here=true keeps this run waiting up to 10 minutes for the answer (default for login, captcha, verification and payment, where the owner usually acts right away in the live browser). Otherwise the run ends as blocked and the task resumes with the answer later, so finish everything else useful first.',
    'Ask one clear question with the context needed to answer it from a phone; offer quick-reply options when the answer is a choice.',
  ].join(' '),
  parameters: params(
    {
      kind: str('What kind of help.', HELP_KINDS),
      title: str('One line the owner sees first, e.g. "Sign in to LinkedIn so I can post".'),
      detail: str('What exactly you need, why, and what you will do with the answer.'),
      options: strList('Quick-reply choices, e.g. ["Approve", "Decline"]. Omit for a free-text answer.'),
      wait_here: bool('Wait for the answer inside this run (see description).'),
    },
    ['kind', 'title', 'detail'],
  ),
  async run(args, ctx) {
    const title = args.title.trim().slice(0, 200);
    if (!title) return fail('The request needs a title.');
    const options = (args.options ?? []).map((o) => o.trim().slice(0, 80)).filter(Boolean).slice(0, 6);
    if (args.kind === 'approval' && options.length === 0) options.push('Approve', 'Decline');
    const wait = args.wait_here ?? WAIT_KINDS.includes(args.kind);
    const r = await requestHelp(ctx, { kind: args.kind, title, detail: args.detail.trim().slice(0, 4000), options, wait });
    if (r.status === 'parked' || r.status === 'timeout') return parkedOutcome(r.help, r.status === 'timeout');
    if (r.status === 'dismissed') {
      return ok(`The owner declined this request ("${title}"). Do not ask again for the same thing; change the plan or finish with the reason.`);
    }
    const response = r.help.response ?? '';
    let text = `The owner answered: "${clip(response, 3000)}".`;
    if (args.kind === 'approval' && isApproval(response)) {
      ctx.state.flags.approvedAtStep = currentStep(ctx);
      text += ' Approval recorded: for the next 12 steps you may carry out exactly what you asked about.';
    }
    if (WAIT_KINDS.includes(args.kind) || ctx.deps.browser.status().running) {
      text += ' The owner may have used the browser meanwhile, so the page may have changed — look at the new snapshot before acting on it.';
    }
    return ok(text);
  },
});

const messageOwner = defineTool<{ content: string }>({
  name: 'message_owner',
  group: 'human',
  description:
    "Send the owner a chat message (markdown): progress reports, results with numbers and links, kickoff notes, questions that do not block you. Keep it short and concrete; the owner reads it on a phone. Not for requests that need an answer before you can continue (use ask_owner).",
  parameters: params({ content: str('The message, markdown, ideally under 150 words.') }, ['content']),
  async run(args, ctx) {
    const content = args.content.trim();
    if (!content) return fail('The message is empty.');
    const { repos, bus, settings } = ctx.deps;
    const message = await repos.messages.add({ campaignId: ctx.campaign.id, role: 'agent', content: content.slice(0, 8000) });
    await bus.emit({ type: 'message', campaignId: ctx.campaign.id, runId: ctx.run.id, title: `Message: ${clip(content.replace(/\s+/g, ' '), 120)}`, data: { message } });
    ctx.state.flags.messagedOwner = true;
    if (ctx.run.kind !== 'chat') void notifyOwner(settings, { type: 'report', title: clip(content.split('\n')[0] ?? content, 140), detail: clip(content, 1500), url: ctx.deps.publicBaseUrl() });
    return ok(`Message sent to the owner [${message.id}].`);
  },
});

export const HUMAN_TOOLS: AgentTool[] = [askOwner, messageOwner];
