import type { AgentTool } from '../types';
import { defineTool, fail, ok, params, str } from './shared';

const MAX_PLAN_CHARS = 4000;

const updatePlan = defineTool<{ plan: string }>({
  name: 'update_plan',
  group: 'control',
  description:
    'Replace your working plan for this run: a short markdown checklist of the remaining steps plus notes — ids, URLs, numbers, findings and anything from earlier results you will still need (long results are shown only once). It is shown to you at every step. At most 4,000 characters.',
  parameters: params({ plan: str('The complete new plan and notes, markdown.') }, ['plan']),
  async run(args, ctx) {
    const plan = args.plan.trim();
    if (!plan) return fail('The plan is empty.');
    ctx.state.plan = plan.slice(0, MAX_PLAN_CHARS);
    const cut = plan.length > MAX_PLAN_CHARS ? ` It was cut to ${MAX_PLAN_CHARS} characters; keep it shorter.` : '';
    return ok(`Plan saved (${ctx.state.plan.length} chars).${cut}`, { redactedArgs: { plan: `<${plan.length} chars>` } });
  },
});

const finish = defineTool<{ status: 'done' | 'failed' | 'blocked'; summary: string }>({
  name: 'finish',
  group: 'control',
  description: [
    'End this run with an honest summary for the owner and for future runs: what you did, the evidence (URLs of posts, pages, ids), the results, and what remains or what you would do next.',
    'done = the objective is achieved and verified. failed = it cannot be achieved now (say why and what would make it possible). blocked = waiting for the owner — only after ask_owner created a request that is still open; the task resumes when they answer.',
  ].join(' '),
  parameters: params(
    { status: str('How the run ended.', ['done', 'failed', 'blocked']), summary: str('The summary, a few sentences or a short markdown list.') },
    ['status', 'summary'],
  ),
  async run(args, ctx) {
    const summary = args.summary.trim().slice(0, 4000);
    if (!summary) return fail('Write a summary of what was done and what remains.');
    if (args.status !== 'blocked') return ok(`Run finished (${args.status}).`, { finish: { status: args.status, summary } });
    const open = (await ctx.deps.repos.help.list({ status: 'open', campaignId: ctx.campaign.id, limit: 200 })).filter((h) => h.runId === ctx.run.id);
    if (open.length === 0) {
      return fail(
        'To end as blocked, first ask the owner with ask_owner — the open request is what brings this task back. If nothing the owner can do would help, finish with status "failed" and explain.',
      );
    }
    return ok('Run finished (blocked).', { finish: { status: 'blocked', summary, helpRequestId: open[0]!.id } });
  },
});

export const CONTROL_TOOLS: AgentTool[] = [updatePlan, finish];
