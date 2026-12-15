// Makes the mock agent look alive: periodic browser actions and steps while working, and chat replies.
import { CURRENT_STEPS, leads as fixtureLeads } from './fixtures.mjs';
import { agentStatus, emit, emitStatus, newId } from './state.mjs';

const ACTIONS = [
  { tool: 'scroll', label: 'Scroll down', dy: 420 },
  { tool: 'click', label: 'Click “When do I start tomatoes?”', x: 380, y: 236 },
  { tool: 'type', label: 'Type the reply', x: 236, y: 397 },
  { tool: 'click', label: 'Click “Comment”', x: 492, y: 397 },
  { tool: 'scroll', label: 'Scroll back up', dy: -420 },
];

const round = (n) => Math.round(n * 100) / 100;

/** Adds the next scripted step to the current run and announces it. */
function addStep(s) {
  const def = CURRENT_STEPS[s.stepCursor % CURRENT_STEPS.length];
  s.stepCursor++;
  const steps = s.steps.get(s.currentRunId) ?? [];
  const step = {
    id: newId('stp'), runId: s.currentRunId, index: steps.length, note: def.note,
    actions: [{ tool: def.tool, args: def.args, ok: true, result: 'Done' }], url: def.url, costUsd: 0.03, createdAt: new Date().toISOString(),
  };
  steps.push(step);
  s.steps.set(s.currentRunId, steps);
  const run = s.runs.find((r) => r.id === s.currentRunId);
  if (run) {
    run.steps = steps.length;
    run.costUsd = round(run.costUsd + step.costUsd);
  }
  s.spentToday = round(s.spentToday + step.costUsd);
  emit(s, 'step', { title: def.note, runId: step.runId, data: { runId: step.runId, index: step.index, note: step.note, actions: step.actions, url: step.url } });
}

function addLead(s, n) {
  const pool = fixtureLeads(Date.now());
  const base = pool[n % pool.length];
  const lead = { ...base, id: newId('led'), name: `${base.name.split(' ')[0]} ${String.fromCharCode(65 + (n % 26))}.`, status: 'new', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  s.leads.unshift(lead);
  emit(s, 'lead.created', { level: 'success', title: `New lead: ${lead.name}`, data: { lead } });
}

/** One simulation beat; exported so tests and /__mock/tick can drive it deterministically. */
export function tick(s, n) {
  if (agentStatus(s).phase !== 'working' || s.chatRun || !s.currentRunId) return;
  const a = ACTIONS[n % ACTIONS.length];
  if (s.browser.running) {
    if (a.dy) s.browser.scrollBy(a.dy);
    else s.browser.ripple(a.x, a.y, '#b45309');
  }
  emit(s, 'action', { persist: false, runId: s.currentRunId, data: { tool: a.tool, label: a.label, ...(a.x === undefined ? {} : { x: a.x, y: a.y }) } });
  if (n % 2 === 1) {
    addStep(s);
    emitStatus(s);
  }
  if (n % 15 === 14) addLead(s, n);
}

export function startSimulation(s, tickMs) {
  let n = 0;
  const timer = setInterval(() => tick(s, n++), tickMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function replyTo(s, text) {
  const t = text.toLowerCase();
  const steps = s.steps.get(s.currentRunId) ?? [];
  const doing = steps[steps.length - 1]?.note ?? 'resting between tasks';
  if (/doing|working|status|now|up to/.test(t)) {
    return `Right now: **${doing.replace(/\.$/, '')}**.\n\nToday I've spent ${new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(s.spentToday)} of the ${new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(s.settings.dailyBudgetUsd)} budget. Next up:\n\n1. Finish the Reddit replies\n2. Draft the spring sowing article`;
  }
  if (/work(ed|s)? best|result|numbers|how.*going/.test(t)) {
    return 'Reddit answers bring the most sign-ups (about 70%). Pinterest is slower but steady. I would keep 60% of the effort on Reddit this week.';
  }
  return "Thanks, noted. I've saved that and will use it from my next step. Anything else you'd like me to change?";
}

/** Owner message → a short chat run, then the agent's reply as a `message` event. */
export function scheduleChatReply(s, owner, delays = { start: 900, reply: 3200 }) {
  const phase = agentStatus(s).phase;
  if (['stopped', 'no_provider', 'budget_exhausted', 'no_campaign'].includes(phase)) return;
  const startedAt = new Date().toISOString();
  const later = (fn, ms) => s.timers.push(setTimeout(fn, ms));
  later(() => {
    s.chatRun = {
      id: newId('run'), campaignId: owner.campaignId, taskId: null, kind: 'chat', status: 'running', title: 'Reply to the owner', provider: 'anthropic',
      model: 'claude-sonnet', steps: 1, inputTokens: 0, outputTokens: 0, costUsd: 0, summary: null, error: null, startedAt, endedAt: null,
    };
    emitStatus(s);
  }, delays.start);
  later(() => {
    const reply = { id: newId('msg'), campaignId: owner.campaignId, role: 'agent', content: replyTo(s, owner.content), createdAt: new Date().toISOString() };
    s.messages.push(reply);
    s.chatRun = null;
    s.spentToday = round(s.spentToday + 0.02);
    emit(s, 'message', { title: 'The agent replied in chat', campaignId: owner.campaignId, data: { message: reply } });
    emitStatus(s);
  }, delays.reply);
}
