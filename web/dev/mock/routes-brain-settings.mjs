// Mock overrides for the Settings and Brain screens. Registered before the core routes (first match wins), they
// bring a few handlers closer to the real server (server/http/routes/settings.ts, memory.ts, auth.ts, accounts.ts):
// validation messages, null clearing a pinned model or a stored password, and the live events the server emits.
import { HttpError, invalid, notFound } from './http.mjs';
import { emit, emitStatus, newId } from './state.mjs';

const now = () => new Date().toISOString();
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const ROLES = ['agent', 'fast', 'research', 'image'];
const PROVIDERS = ['anthropic', 'openai', 'google'];
const KINDS = ['playbook', 'lesson', 'skill', 'fact', 'research', 'note'];

function merge(target, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (isObj(v) && isObj(target[k])) merge(target[k], v);
    else if (v !== undefined) target[k] = v;
  }
  return target;
}

const num = (v, min, max, int, label) => {
  if (v === undefined) return;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (int && !Number.isInteger(v))) {
    throw invalid(`${label} must be ${int ? 'a whole number' : 'a number'} from ${min} to ${max}`);
  }
};

/** '' or null clears a URL setting; anything else must match the pattern (as the real zod schema does). */
function url(obj, key, pattern, message) {
  if (!obj || !(key in obj) || obj[key] === undefined) return;
  const v = obj[key] === null ? null : String(obj[key]).trim();
  if (v === null || v === '') obj[key] = null;
  else if (!pattern.test(v)) throw invalid(message);
  else obj[key] = v;
}

function validateSettings(body) {
  if (!isObj(body)) throw invalid('Expected an object');
  if (body.autonomy !== undefined && !['full', 'balanced', 'supervised'].includes(body.autonomy)) throw invalid('autonomy: invalid option');
  if (body.effort !== undefined && !['low', 'medium', 'high'].includes(body.effort)) throw invalid('effort: invalid option');
  num(body.dailyBudgetUsd, 0, 10_000, false, 'dailyBudgetUsd');
  num(body.spendAllowanceUsd, 0, 100_000, false, 'spendAllowanceUsd');
  num(body.maxStepsPerTask, 5, 200, true, 'maxStepsPerTask');
  num(body.idleSeconds, 0, 3600, true, 'idleSeconds');
  num(body.learning?.everyHours, 1, 720, false, 'learning.everyHours');
  num(body.review?.everyHours, 1, 720, false, 'review.everyHours');
  num(body.browser?.width, 800, 1920, true, 'browser.width');
  num(body.browser?.height, 600, 1200, true, 'browser.height');
  url(body, 'notifyWebhookUrl', /^https:\/\//i, 'The notification webhook must be an https:// URL');
  url(body.browser, 'cdpUrl', /^(wss?|https?):\/\//i, 'The remote browser address must start with ws://, wss://, http:// or https://');
  for (const field of ['models', 'replitModels']) {
    if (body[field] === undefined) continue;
    if (!isObj(body[field])) throw invalid(`${field}: expected an object`);
    for (const [role, choice] of Object.entries(body[field])) {
      if (!ROLES.includes(role)) throw invalid(`${field}.${role}: unknown role`);
      if (choice === null || choice === undefined) continue;
      if (!isObj(choice) || !PROVIDERS.includes(choice.provider) || !String(choice.model ?? '').trim()) throw invalid(`${field}.${role}: invalid model`);
    }
  }
  if (body.aiSource !== undefined && body.aiSource !== null && !['keys', 'replit'].includes(body.aiSource)) throw invalid('aiSource: invalid option');
  if (body.blockedDomains !== undefined && (!Array.isArray(body.blockedDomains) || body.blockedDomains.length > 200)) {
    throw invalid('blockedDomains: at most 200 entries');
  }
}

export function registerBrainSettings(router) {
  const r = (m, p, h) => router.add(m, p, h);

  r('PATCH', '/api/settings', ({ s, body }) => {
    validateSettings(body);
    merge(s.settings, body);
    // The real server drops null pins (deepMerge + sanitize), so "automatic" means the key is absent.
    for (const role of ROLES) if (s.settings.models?.[role] === null) delete s.settings.models[role];
    for (const role of ROLES) if (s.settings.replitModels?.[role] === null) delete s.settings.replitModels[role];
    emitStatus(s);
    return s.settings;
  });

  // As server/http/routes/settings.ts: a test message to the saved webhook (nothing is sent by the mock). Addresses
  // containing "fail" answer like a refusing webhook; private hosts like the outbound guard.
  r('POST', '/api/settings/notify-test', ({ s }) => {
    const url = s.settings.notifyWebhookUrl;
    if (!url) throw invalid('Save a notification webhook address first, then send a test.');
    const host = (() => {
      try {
        return new URL(url).hostname;
      } catch {
        return '';
      }
    })();
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.)/.test(host)) {
      return { ok: false, status: null, message: `Not sent: ${host} is a private address and cannot be opened. Use a public https address.` };
    }
    if (/fail/i.test(url)) return { ok: false, status: 404, message: 'The webhook refused the message (HTTP 404 Not Found). Check that the address is still valid.' };
    return { ok: true, status: 200, message: 'Sent. The webhook accepted the message (HTTP 200 OK).' };
  });

  // As GET /api/usage: calls, tokens and cost per provider, model, role and billing source. The mock derives them from
  // its runs (billed to Replit credits in the 'replit' scenario).
  r('GET', '/api/usage', ({ s, query }) => {
    const raw = query.get('days');
    if (raw !== null && raw !== '' && !Number.isInteger(Number(raw))) throw invalid('days must be a whole number');
    const days = Math.max(1, Math.min(365, Number(raw) || 30));
    const since = new Date(Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`) - (days - 1) * 86_400_000);
    const rows = new Map();
    const replit = s.scenario === 'replit';
    const add = (provider, model, role, calls, inputTokens, outputTokens, costUsd, billing = 'keys') => {
      const key = `${provider}:${model}:${role}:${billing}`;
      const row = rows.get(key) ?? { provider, model, role, calls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, billing };
      row.calls += calls;
      row.inputTokens += inputTokens;
      row.outputTokens += outputTokens;
      row.costUsd = Math.round((row.costUsd + costUsd) * 1e6) / 1e6;
      rows.set(key, row);
    };
    for (const run of s.runs) {
      if (!run.provider || !run.model || Date.parse(run.startedAt) < since.getTime()) continue;
      const model = replit ? (run.kind === 'chat' ? 'claude-haiku-4-5' : 'claude-opus-5') : run.model;
      add(run.provider, model, run.kind === 'chat' ? 'fast' : 'agent', Math.max(1, run.steps), run.inputTokens, run.outputTokens, run.costUsd, replit ? 'replit' : 'keys');
    }
    if (s.runs.length) add('google', 'gemini-flash', 'fast', 42, 61_000, 8_200, 0.03);
    const list = [...rows.values()].sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls);
    const totals = { calls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0 };
    const bySource = { keys: 0, replit: 0 };
    for (const r of list) {
      for (const k of Object.keys(totals)) totals[k] += r[k];
      bySource[r.billing] = Math.round((bySource[r.billing] + r.costUsd) * 1e6) / 1e6;
    }
    return { days, since: since.toISOString(), rows: list, totals, bySource };
  });

  r('POST', '/api/auth/password', ({ s, body }) => {
    if (typeof body.newPassword !== 'string' || body.newPassword.length < 8) throw invalid('Use at least 8 characters');
    if (body.currentPassword !== s.password) throw new HttpError(401, 'unauthorized', 'The current password is not right');
    s.password = body.newPassword;
    return { ok: true };
  });

  r('PATCH', '/api/memories/:id', ({ s, params, body }) => {
    const m = s.memories.find((x) => x.id === params.id);
    if (!m) throw notFound('Memory not found');
    if ('kind' in body && !KINDS.includes(body.kind)) throw invalid('kind: invalid option');
    if ('title' in body && !String(body.title ?? '').trim()) throw invalid('Give it a title');
    if ('content' in body && !String(body.content ?? '').trim()) throw invalid('Write the content');
    if ('importance' in body && (!Number.isInteger(body.importance) || body.importance < 1 || body.importance > 5)) throw invalid('importance: 1 to 5');
    for (const k of ['campaignId', 'kind', 'title', 'content', 'tags', 'source', 'importance', 'status']) if (k in body) m[k] = body[k];
    m.updatedAt = now();
    emit(s, 'memory.saved', {
      title: `You ${m.status === 'archived' ? 'archived a' : 'updated a'} ${m.kind}: ${m.title}`,
      campaignId: m.campaignId,
      data: { memory: { id: m.id, kind: m.kind, title: m.title } },
    });
    return m;
  });

  r('POST', '/api/learn', ({ s, body }) => {
    const link = typeof body.url === 'string' ? body.url.trim() : '';
    const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
    if (!body.campaignId) throw invalid('campaignId: required');
    if (!s.campaigns.some((c) => c.id === body.campaignId)) throw notFound('Campaign not found');
    if (link && !/^https?:\/\/[^\s/]+\.[^\s]+$/i.test(link)) throw invalid('url: must be a web address (http:// or https://)');
    if (!link && !topic) throw invalid('Give a URL or a topic to study');
    const t = {
      id: newId('tsk'), campaignId: body.campaignId, title: `Study: ${topic || link}`.slice(0, 160),
      description: 'The owner asked you to study this to sell better.', kind: 'learning', status: 'todo', priority: 70, createdBy: 'owner',
      result: null, blockedReason: null, helpRequestId: null, notBefore: null, attempts: 0,
      createdAt: now(), updatedAt: now(), startedAt: null, finishedAt: null,
    };
    s.tasks.push(t);
    emit(s, 'task.updated', { title: `Task added: ${t.title}`, campaignId: t.campaignId, data: { task: t } });
    return t;
  });

  r('PATCH', '/api/accounts/:id', ({ s, params, body }) => {
    const a = s.accounts.find((x) => x.id === params.id);
    if (!a) throw notFound('Account not found');
    for (const k of ['campaignId', 'site', 'label', 'username', 'loginUrl', 'notes', 'status']) if (k in body) a[k] = body[k];
    // '' or absent keeps the stored password; null clears it; a value replaces it.
    if (body.password === null) a.hasPassword = false;
    else if (typeof body.password === 'string' && body.password) a.hasPassword = true;
    a.updatedAt = now();
    return a;
  });
}
