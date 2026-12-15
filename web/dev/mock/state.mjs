// In-memory state of the mock Rainmaker server: scenario fixtures, the agent status and an event bus.
import { FakeBrowser } from './browser.mjs';
import * as fx from './fixtures.mjs';

export const SCENARIOS = ['ready', 'fresh', 'login'];

const DEFAULT_SETTINGS = {
  autonomy: 'full', dailyBudgetUsd: 10, spendAllowanceUsd: 0, maxStepsPerTask: 40, idleSeconds: 20, effort: 'medium',
  models: {}, business: { ownerName: '', businessName: '', email: '', phone: '', website: '', address: '', notes: '' },
  blockedDomains: [], learning: { enabled: true, everyHours: 24 }, review: { everyHours: 24 }, notifyWebhookUrl: null,
  browser: { width: 1280, height: 800, cdpUrl: null },
};

const PROVIDERS = [
  { id: 'anthropic', label: 'Anthropic (Claude)', defaults: { agent: 'claude-sonnet', fast: 'claude-haiku', research: 'claude-sonnet' } },
  { id: 'openai', label: 'OpenAI (GPT)', defaults: { agent: 'gpt-large', fast: 'gpt-mini', research: 'gpt-large', image: 'gpt-image' } },
  { id: 'google', label: 'Google (Gemini)', defaults: { agent: 'gemini-pro', fast: 'gemini-flash', research: 'gemini-pro', image: 'gemini-image' } },
];

let idSeq = 0;
export const newId = (prefix) => `${prefix}_${Date.now().toString(36).slice(-6)}${(++idSeq).toString(36).padStart(4, '0')}`;

function history(now) {
  const rows = [
    [60 * 24 * 6, 'run.started', 'info', 'Started onboarding: Sprout Planner', 'run_onboard03'],
    [60 * 24 * 6 - 22, 'run.finished', 'success', 'Onboarding finished: brief, strategy and 7 tasks', 'run_onboard03'],
    [60 * 24 * 5 - 38, 'page.saved', 'success', 'Published landing page “Sprout Planner”', 'run_landing04'],
    [60 * 30, 'memory.saved', 'info', 'Saved research: Pinterest group boards for planners', null],
    [60 * 26, 'task.updated', 'warn', 'Task failed: Share the launch post in a Facebook group', 'run_fbgroup06'],
    [60 * 20, 'run.finished', 'success', 'Strategy review: Reddit brings 70% of sign-ups', 'run_review002'],
    [60 * 8, 'conversion', 'success', 'Sale recorded: $19 (thank-you page)', null],
    [60 * 5, 'lead.created', 'success', 'New lead: Tom Okafor', null],
    [60 * 3, 'message', 'info', 'The agent replied in chat', 'run_chat00005'],
    [95, 'help.created', 'warn', 'Needs you: Offer a 15% launch code?', null],
    [46, 'help.created', 'warn', 'Needs you: Sign in to Instagram', null],
    [35, 'lead.created', 'success', 'New lead: Maya R.', null],
    [12, 'run.started', 'info', 'Started: Answer planning questions on r/gardening', 'run_current01'],
  ];
  const steps = fx.stepsFor(now, 'run_current01', 6).map((st) => [12 - st.index * 1.5 - 0.5, 'step', 'info', st.note, 'run_current01', st]);
  return [...rows, ...steps].sort((a, b) => b[0] - a[0]);
}

export function createState({ scenario = 'ready', password = 'demo-password', setupCode = '123456', baseUrl = '', now = Date.now() } = {}) {
  const ready = scenario === 'ready';
  const s = {
    scenario, password, setupCode, baseUrl,
    auth: { configured: scenario !== 'fresh', authenticated: ready, setupCodeRequired: scenario === 'fresh', appName: 'Rainmaker' },
    settings: structuredClone(DEFAULT_SETTINGS),
    keys: ready ? { anthropic: { hint: 'x7Qa', source: 'app' }, google: { hint: 'mE2k', source: 'env' } } : {},
    providerErrors: {},
    campaigns: ready ? fx.campaigns(now) : [],
    files: ready ? fx.files(now) : [],
    tasks: ready ? fx.tasks(now) : [],
    runs: ready ? fx.runs(now) : [],
    steps: new Map(ready ? [['run_current01', fx.stepsFor(now, 'run_current01', 7)], ...fx.pastSteps(now)] : []),
    help: ready ? fx.help(now) : [],
    messages: ready ? fx.messages(now) : [],
    leads: ready ? fx.leads(now) : [],
    conversions: ready ? fx.conversions(now) : [],
    pages: ready ? fx.pages(now, baseUrl) : [],
    links: ready ? fx.links(now, baseUrl) : [],
    accounts: ready ? fx.accounts(now) : [],
    memories: ready ? fx.memories(now) : [],
    series: new Map(ready ? [['cmp_sprout0001', fx.metricSeries(now, 7)]] : []),
    events: [],
    eventSeq: 0,
    enabled: ready,
    control: 'agent',
    spentToday: ready ? 2.84 : 0,
    currentRunId: ready ? 'run_current01' : null,
    chatRun: null,
    stepCursor: 6,
    storage: { kind: 'pglite', durable: true },
    warnings: [],
    viewers: 0,
    listeners: new Set(),
    /** Pending simulation timers, cleared when the scenario is reset. */
    timers: [],
    browser: null,
  };
  if (ready) {
    s.settings.business = { ...s.settings.business, ownerName: 'Alex', businessName: 'Sprout Planner Co.', email: 'hello@sproutplanner.example', website: 'https://sproutplanner.example' };
    s.settings.dailyBudgetUsd = 8;
    for (const [minutes, type, level, title, runId, data] of history(now)) {
      s.events.push({ id: ++s.eventSeq, ts: fx.ago(now, minutes), type, level, campaignId: 'cmp_sprout0001', runId, title, data: data ?? eventData(s, type, title, runId) });
    }
  }
  s.browser = new FakeBrowser({
    width: s.settings.browser.width,
    height: s.settings.browser.height,
    url: ready ? 'https://www.reddit.com/r/gardening/new/' : 'about:blank',
    running: ready,
    onStatus: () => emit(s, 'browser', { data: browserStatus(s), persist: false }),
  });
  return s;
}

function eventData(s, type, title, runId) {
  if (type === 'lead.created') return { lead: s.leads.find((l) => title.endsWith(l.name)) ?? null };
  if (type === 'help.created') return { help: s.help.find((h) => title.endsWith(h.title)) ?? null };
  if (type === 'message') return { message: s.messages[s.messages.length - 1] };
  if (type === 'page.saved') return { page: s.pages[0] };
  if (type.startsWith('run.')) return { run: s.runs.find((r) => r.id === runId) ?? null };
  if (type === 'conversion') return { conversion: s.conversions[s.conversions.length - 1] };
  return {};
}

export function providerStatus(s) {
  return PROVIDERS.map((p) => {
    const key = s.keys[p.id];
    return { id: p.id, label: p.label, configured: !!key, source: key?.source ?? null, keyHint: key?.hint ?? null, lastError: s.providerErrors[p.id] ?? null, defaults: p.defaults };
  });
}

export function browserStatus(s) {
  const b = s.browser;
  return {
    running: b.running, mode: 'local', control: s.control, url: b.running ? b.url() : null, title: b.running ? b.tabsInfo().find((t) => t.active)?.title ?? null : null,
    tabs: b.running ? b.tabsInfo() : [], viewport: { width: b.width, height: b.height }, viewers: s.viewers,
    lastError: b.lastError, stateSavedAt: b.running ? new Date(Date.now() - 4 * 60_000).toISOString() : null,
  };
}

function currentRun(s) {
  if (s.chatRun) return s.chatRun;
  return s.runs.find((r) => r.id === s.currentRunId) ?? null;
}

export function agentStatus(s) {
  const run = currentRun(s);
  const task = run?.taskId ? (s.tasks.find((t) => t.id === run.taskId) ?? null) : null;
  const base = {
    enabled: s.enabled, currentRun: null, currentTask: null, control: s.control, spentTodayUsd: s.spentToday,
    dailyBudgetUsd: s.settings.dailyBudgetUsd, nextWakeAt: null, lastError: null, openHelp: s.help.filter((h) => h.status === 'open').length,
  };
  if (!s.enabled) return { ...base, phase: 'stopped', detail: 'Switched off. Switch it on to resume selling.' };
  if (!providerStatus(s).some((p) => p.configured)) return { ...base, phase: 'no_provider', detail: 'Add an AI key so the agent can think.' };
  if (!s.campaigns.some((c) => c.status === 'active')) return { ...base, phase: 'no_campaign', detail: 'Add a product to sell.' };
  if (s.control === 'human') return { ...base, phase: 'waiting_human', detail: 'You are driving the browser. The agent continues when you hand it back.' };
  if (s.spentToday >= s.settings.dailyBudgetUsd) return { ...base, phase: 'budget_exhausted', detail: 'Today’s budget is used up. Back at midnight UTC.', nextWakeAt: nextUtcMidnight() };
  if (run) {
    const steps = s.steps.get(run.id) ?? [];
    const detail = s.chatRun ? 'Replying to your message' : (steps[steps.length - 1]?.note ?? run.title);
    return { ...base, phase: 'working', detail, currentRun: run, currentTask: task };
  }
  return { ...base, phase: 'idle', detail: 'Between tasks: resting before the next one.', nextWakeAt: new Date(Date.now() + 90_000).toISOString() };
}

function nextUtcMidnight() {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

/** Publishes an event to SSE/WS listeners; persisted events get an id and are kept for replay. */
export function emit(s, type, { level = 'info', title = '', data = {}, persist = true, campaignId = 'cmp_sprout0001', runId = null } = {}) {
  const ev = { id: persist ? ++s.eventSeq : 0, ts: new Date().toISOString(), type, level, campaignId, runId, title, data };
  if (persist) {
    s.events.push(ev);
    if (s.events.length > 1000) s.events.splice(0, s.events.length - 1000);
  }
  for (const fn of s.listeners) fn(ev);
  return ev;
}

export function emitStatus(s) {
  return emit(s, 'agent.status', { data: agentStatus(s), persist: false });
}

/** Builds /api/metrics for a campaign (or all) over `days`, with the previous period for deltas. */
export function metrics(s, campaignId, days) {
  const n = Math.max(1, Math.min(365, days || 7));
  const sets = campaignId ? [s.series.get(campaignId) ?? []] : [...s.series.values()];
  const keys = ['views', 'clicks', 'leads', 'conversions', 'revenue', 'costUsd'];
  const zero = () => Object.fromEntries(keys.map((k) => [k, 0]));
  const byDay = new Map();
  for (const series of sets) {
    for (const p of series) {
      const acc = byDay.get(p.day) ?? { day: p.day, ...zero() };
      for (const k of keys) acc[k] = Math.round((acc[k] + p[k]) * 100) / 100;
      byDay.set(p.day, acc);
    }
  }
  const all = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  const today = new Date().toISOString().slice(0, 10);
  const pad = (list, count, endOffset) =>
    Array.from({ length: count }, (_, i) => {
      const day = new Date(Date.parse(`${today}T00:00:00Z`) - (endOffset + count - 1 - i) * 86_400_000).toISOString().slice(0, 10);
      return list.find((p) => p.day === day) ?? { day, ...zero() };
    });
  const series = pad(all, n, 0);
  const prev = pad(all, n, n);
  const sum = (list) => Object.fromEntries(keys.map((k) => [k, Math.round(list.reduce((a, p) => a + p[k], 0) * 100) / 100]));
  const links = s.links.filter((l) => !campaignId || l.campaignId === campaignId);
  const channels = new Map();
  for (const l of links) channels.set(l.channel, (channels.get(l.channel) ?? 0) + l.clicks);
  return {
    days: n, totals: sum(series), previous: sum(prev), series,
    byChannel: [...channels].map(([channel, clicks]) => ({ channel, clicks, leads: s.leads.filter((l) => l.source.startsWith(channel.slice(0, 2))).length })),
    topLinks: [...links].sort((a, b) => b.clicks - a.clicks).slice(0, 5).map((l) => ({ code: l.code, label: l.label, channel: l.channel, clicks: l.clicks })),
    topPages: s.pages.filter((p) => !campaignId || p.campaignId === campaignId).map((p) => ({ slug: p.slug, title: p.title, views: p.views, submissions: p.submissions })),
  };
}

/** Detaches an old state from the outside world (listeners, timers) when the mock is reset. */
export function disposeState(s) {
  s.listeners.clear();
  for (const t of s.timers) clearTimeout(t);
  s.timers.length = 0;
  if (s.startTimer) clearTimeout(s.startTimer);
}
