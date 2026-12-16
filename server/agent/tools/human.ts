import type { HelpAction, HelpKind, HelpRequest } from '../../../shared/types';
import { notifyOwner } from '../../util/notify';
import { sleep } from '../../util/misc';
import { addGrant, describeGrant, type GrantKind, grantForAnswer, isApproval, liftDailyLimit, MAX_GRANT_TIMES, normalizeSite } from '../grants';
import type { AgentTool, ToolContext, ToolOutcome } from '../types';
import { bool, clip, defineTool, fail, int, ok, params, str, strList } from './shared';

export { isApproval };

/** How long ask_owner / request_spend wait for an answer in place. Mutable so tests can shorten the window. */
export const helpWait = { pollMs: 2000, timeoutMs: 10 * 60_000 };

/** Help kinds that need the owner's hands on the live browser; the run waits for them by default. */
const WAIT_KINDS: HelpKind[] = ['login', 'captcha', 'verification', 'payment'];
const HELP_KINDS: HelpKind[] = ['login', 'captcha', 'verification', 'approval', 'question', 'payment', 'other'];

export interface HelpAsk {
  kind: HelpKind;
  title: string;
  detail: string;
  options: string[];
  wait: boolean;
  /** What "Approve" allows, for approvals and spend requests. */
  action?: HelpAction;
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
    action: ask.action ?? null,
  });
  await bus.emit({ type: 'help.created', level: 'warn', campaignId: ctx.campaign.id, runId: ctx.run.id, title: `Needs you: ${help.title}`, data: { help } });
  const detail = ask.action ? `Approve: ${ask.action.summary}.\n\n${help.detail}` : help.detail;
  void notifyOwner(settings, { type: 'help', title: `Needs you: ${help.title}`, detail, url: ctx.deps.publicBaseUrl(), data: { helpId: help.id, kind: help.kind } });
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

/** What ask_owner kind "approval" can ask for (purchases go through request_spend). */
const APPROVAL_ACTIONS: Exclude<GrantKind, 'purchase'>[] = ['post', 'signup', 'publish_page', 'public_file', 'more_posts'];

/** The structured approval of an ask_owner call, or the reason it is incomplete. */
function approvalAction(args: { action?: string; site?: string; times?: number }, ctx: ToolContext): HelpAction | string {
  const kind = args.action as (typeof APPROVAL_ACTIONS)[number] | undefined;
  if (!kind || !APPROVAL_ACTIONS.includes(kind)) {
    return `For kind "approval", say what the owner approves: action (${APPROVAL_ACTIONS.map((a) => `"${a}"`).join(', ')}) and site (the host name, e.g. "reddit.com"; for publish_page the page slug, for public_file the file name). To buy something use request_spend; for a decision that unlocks no action use kind "question".`;
  }
  const given = args.site?.trim() ?? '';
  const browserKind = kind === 'post' || kind === 'signup' || kind === 'more_posts';
  const site = normalizeSite(kind, given || (browserKind ? (ctx.deps.browser.status().url ?? '') : ''));
  const hostname = site.split(':')[0] ?? '';
  if (!site || (browserKind && site !== '*' && !hostname.includes('.') && hostname !== 'localhost')) {
    return browserKind
      ? `Give site: the host name of the site where you will do it, e.g. "reddit.com" (or open the page first; the current page's site is used when site is omitted).`
      : `Give site: ${kind === 'publish_page' ? 'the slug of the landing page' : 'the file name'}.`;
  }
  const times = kind === 'post' || kind === 'signup' ? Math.max(1, Math.min(MAX_GRANT_TIMES, Math.round(args.times ?? 1))) : 1;
  const action: HelpAction = { kind, site, summary: '', ...(times > 1 ? { times } : {}) };
  action.summary = describeGrant(action);
  return action;
}

/** Record what the owner just approved: a grant for this run and its task, or today's lifted posting limit. */
export async function recordApproval(ctx: ToolContext, help: HelpRequest): Promise<string> {
  const grant = grantForAnswer(help);
  if (!grant) return '';
  if (grant.kind === 'more_posts') {
    await liftDailyLimit(ctx.deps, grant.site);
    await addGrant(ctx.deps, ctx.task?.id ?? null, ctx.state, { ...grant, usesLeft: 0 });
    return ` Approved: ${grant.summary}.`;
  }
  await addGrant(ctx.deps, ctx.task?.id ?? null, ctx.state, grant);
  const uses = grant.usesLeft > 1 ? `${grant.usesLeft} times` : 'once';
  return ` Approval recorded: you may now ${grant.summary.replace(/ \(up to \d+ times\)$/, '')}, ${uses}. It is used up by that action; anything else still needs its own approval.`;
}

const askOwner = defineTool<{ kind: HelpKind; title: string; detail: string; options?: string[]; wait_here?: boolean; action?: string; site?: string; times?: number }>({
  name: 'ask_owner',
  group: 'human',
  description: [
    'Ask the owner for something only they can do or decide. They get a notification and answer in the dashboard.',
    'Kinds: login (sign in to a site in the live browser), captcha (a CAPTCHA or "are you human" check), verification (2FA code, e-mail or phone confirmation), payment (the owner enters card details after request_spend was approved), approval (permission for one guarded action: give action and site, and describe in detail exactly what you will publish/send/create), question (a fact or decision you cannot find or should not guess), other.',
    'An approval allows that one action (or `times` of them) on that site only, for 24 hours; it is used up when the action has run. Ask for each guarded action you need (times=2 when the site needs two publishing buttons, such as Reply to open the box and then Post); purchases go through request_spend instead.',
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
      action: str(
        'kind "approval" only: what the owner approves. post = a post, reply, comment, message, invitation or other submit that others see; signup = create an account; publish_page = publish a landing page; public_file = make a file public; more_posts = lift today\'s posting limit on the site.',
        APPROVAL_ACTIONS,
      ),
      site: str('kind "approval" only: host name of the site ("reddit.com"; default: the current page\'s site); for publish_page the page slug, for public_file the file name; for more_posts "all" lifts the overall limit.'),
      times: int(`kind "approval" only, post or signup: how many such actions the approval covers (1-${MAX_GRANT_TIMES}, default 1). Say so in the detail.`),
    },
    ['kind', 'title', 'detail'],
  ),
  async run(args, ctx) {
    const title = args.title.trim().slice(0, 200);
    if (!title) return fail('The request needs a title.');
    const options = (args.options ?? []).map((o) => o.trim().slice(0, 80)).filter(Boolean).slice(0, 6);
    let action: HelpAction | undefined;
    const detail = args.detail.trim().slice(0, 4000);
    if (args.kind === 'approval') {
      const a = approvalAction(args, ctx);
      if (typeof a === 'string') return fail(a);
      action = a;
      if (options.length === 0) options.push('Approve', 'Decline');
    }
    const wait = args.wait_here ?? WAIT_KINDS.includes(args.kind);
    const r = await requestHelp(ctx, { kind: args.kind, title, detail, options, wait, action });
    if (r.status === 'parked' || r.status === 'timeout') return parkedOutcome(r.help, r.status === 'timeout');
    if (r.status === 'dismissed') {
      return ok(`The owner declined this request ("${title}"). Do not ask again for the same thing; change the plan or finish with the reason.`);
    }
    const response = r.help.response ?? '';
    let text = `The owner answered: "${clip(response, 3000)}".`;
    if (args.kind === 'approval' && isApproval(response)) text += await recordApproval(ctx, r.help);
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
