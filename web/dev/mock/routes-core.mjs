// Mock API routes: auth, state, settings, providers, agent, campaigns, files, tasks, runs, events, memory, help, chat.
import { HttpError, invalid, notFound, raw } from './http.mjs';
import { scheduleChatReply } from './sim.mjs';
import { agentStatus, aiStatus, browserStatus, emit, emitStatus, newId, providerStatus, REPLIT } from './state.mjs';

const now = () => new Date().toISOString();
const ok = { ok: true };
const find = (list, id, what) => list.find((x) => x.id === id) ?? (() => { throw notFound(`${what} not found`); })();
const limitOf = (q, def, max = 500) => Math.max(1, Math.min(max, Number(q.get('limit')) || def));
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

function deepMerge(target, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (isObj(v) && isObj(target[k])) deepMerge(target[k], v);
    else if (v !== undefined) target[k] = v;
  }
  return target;
}

const MODELS = {
  anthropic: [['claude-opus', 'Claude Opus'], ['claude-sonnet', 'Claude Sonnet'], ['claude-haiku', 'Claude Haiku']],
  openai: [['gpt-large', 'GPT (large)'], ['gpt-mini', 'GPT mini'], ['gpt-image', 'GPT Image']],
  google: [['gemini-pro', 'Gemini Pro'], ['gemini-flash', 'Gemini Flash'], ['gemini-image', 'Gemini Image']],
};

export function startRun(s, { kind, title, taskId = null, campaignId }) {
  const run = {
    id: newId('run'), campaignId, taskId, kind, status: 'running', title, provider: 'anthropic', model: 'claude-sonnet', steps: 0,
    inputTokens: 0, outputTokens: 0, costUsd: 0, summary: null, error: null, startedAt: now(), endedAt: null,
  };
  s.runs.unshift(run);
  s.steps.set(run.id, []);
  s.currentRunId = run.id;
  if (taskId) Object.assign(find(s.tasks, taskId, 'Task'), { status: 'in_progress', startedAt: now(), updatedAt: now() });
  emit(s, 'run.started', { title: `Started: ${title}`, runId: run.id, campaignId, data: { run } });
}

/** Picks what the agent would do next: onboard a fresh campaign, else the top runnable task. */
function startNext(s) {
  if (s.currentRunId) return;
  const fresh = s.campaigns.find((c) => c.status === 'active' && !c.onboardedAt);
  if (fresh) return startRun(s, { kind: 'onboard', title: `Onboarding: ${fresh.name}`, campaignId: fresh.id });
  const next = s.tasks.filter((t) => t.status === 'todo' && (!t.notBefore || t.notBefore <= now())).sort((a, b) => b.priority - a.priority)[0];
  if (next) startRun(s, { kind: 'task', title: next.title, taskId: next.id, campaignId: next.campaignId });
}

function finishRun(s, status) {
  const run = s.runs.find((r) => r.id === s.currentRunId);
  s.currentRunId = null;
  if (!run) return;
  Object.assign(run, { status, endedAt: now(), summary: status === 'stopped' ? 'Stopped by the owner.' : run.summary });
  const task = run.taskId ? s.tasks.find((t) => t.id === run.taskId) : null;
  if (task && task.status === 'in_progress') Object.assign(task, { status: 'todo', updatedAt: now() });
  emit(s, 'run.finished', { level: status === 'stopped' ? 'warn' : 'success', title: `Stopped: ${run.title}`, runId: run.id, data: { run } });
}

function campaignFields(body, partial) {
  const out = {};
  if (!partial || 'name' in body) {
    if (typeof body.name !== 'string' || !body.name.trim()) throw invalid('Give the product a name');
    out.name = body.name.trim().slice(0, 200);
  }
  for (const k of ['sourceUrl', 'ctaUrl']) if (k in body) out[k] = body[k] ? String(body[k]) : null;
  for (const k of ['goal', 'notes', 'strategy']) if (k in body) out[k] = String(body[k] ?? '');
  if ('status' in body) {
    if (!['draft', 'active', 'paused', 'archived'].includes(body.status)) throw invalid('Unknown status');
    out.status = body.status;
  }
  if ('brief' in body) out.brief = body.brief;
  return out;
}

export function registerCore(router) {
  const r = (m, p, h) => router.add(m, p, h);

  r('GET', '/api/auth/state', ({ s }) => s.auth);
  r('POST', '/api/auth/setup', ({ s, body }) => {
    if (s.auth.configured) throw new HttpError(409, 'conflict', 'A password already exists');
    if (s.auth.setupCodeRequired && String(body.setupCode ?? '').trim() !== s.setupCode) throw invalid('That setup code is not right. Copy it from the server log.');
    if (typeof body.password !== 'string' || body.password.length < 8) throw invalid('Use at least 8 characters');
    s.password = body.password;
    Object.assign(s.auth, { configured: true, authenticated: true, setupCodeRequired: false });
    return s.auth;
  });
  r('POST', '/api/auth/login', ({ s, body }) => {
    s.loginFailures = s.loginFailures ?? 0;
    if (s.loginFailures >= 5) throw new HttpError(429, 'rate_limited', 'Too many attempts. Wait a minute and try again.');
    if (body.password !== s.password) {
      s.loginFailures++;
      throw new HttpError(401, 'unauthorized', 'Wrong password');
    }
    s.loginFailures = 0;
    s.auth.authenticated = true;
    return s.auth;
  });
  r('POST', '/api/auth/logout', ({ s }) => ((s.auth.authenticated = false), ok));
  r('POST', '/api/auth/password', ({ s, body }) => {
    if (body.currentPassword !== s.password) throw invalid('The current password is not right');
    if (typeof body.newPassword !== 'string' || body.newPassword.length < 8) throw invalid('Use at least 8 characters');
    s.password = body.newPassword;
    return ok;
  });

  r('GET', '/api/state', ({ s }) => ({
    appName: s.auth.appName, version: '0.1.0-mock', publicBaseUrl: s.baseUrl, agent: agentStatus(s), browser: browserStatus(s),
    providers: providerStatus(s), ai: aiStatus(s), campaigns: s.campaigns, storage: s.storage, warnings: s.warnings,
  }));
  r('GET', '/api/ai', ({ s }) => aiStatus(s));
  r('GET', '/api/settings', ({ s }) => s.settings);
  r('PATCH', '/api/settings', ({ s, body }) => {
    if (!isObj(body)) throw invalid('Expected an object');
    deepMerge(s.settings, body);
    emitStatus(s);
    return s.settings;
  });

  r('GET', '/api/providers', ({ s }) => providerStatus(s));
  r('PUT', '/api/providers/:id/key', ({ s, params, body }) => {
    const key = String(body.apiKey ?? '').trim();
    if (!MODELS[params.id]) throw notFound('Unknown provider');
    if (key.length < 20 || /bad|invalid/i.test(key)) {
      s.providerErrors[params.id] = 'The provider rejected this key (401 invalid key).';
      throw invalid('The provider rejected this key. Check that you copied all of it.');
    }
    s.keys[params.id] = { hint: key.slice(-4), source: 'app' };
    delete s.providerErrors[params.id];
    emitStatus(s);
    return providerStatus(s).find((p) => p.id === params.id);
  });
  r('DELETE', '/api/providers/:id/key', ({ s, params }) => {
    if (s.keys[params.id]?.source === 'env') throw new HttpError(409, 'conflict', 'This key comes from an environment secret. Remove it there.');
    delete s.keys[params.id];
    emitStatus(s);
    return providerStatus(s).find((p) => p.id === params.id) ?? (() => { throw notFound('Unknown provider'); })();
  });
  r('GET', '/api/providers/:id/models', ({ s, params, query }) => {
    const source = query.get('source') ?? 'keys';
    if (source !== 'keys' && source !== 'replit') throw invalid('source must be "keys" or "replit"');
    if (source === 'replit') {
      if (!s.replit.providers.includes(params.id)) return [];
      return REPLIT.models[params.id].map((id) => ({ id, label: id, provider: params.id, vision: !id.includes('image'), tools: !id.includes('image'), image: id.includes('image'), contextWindow: null }));
    }
    if (!s.keys[params.id]) throw new HttpError(409, 'conflict', 'Add a key for this provider first');
    return (MODELS[params.id] ?? []).map(([id, label]) => ({ id, label, provider: params.id, vision: !id.includes('image'), tools: !id.includes('image'), image: id.includes('image'), contextWindow: 200000 }));
  });

  r('POST', '/api/agent/enable', ({ s }) => {
    s.enabled = true;
    if (agentStatus(s).phase === 'idle') startNext(s);
    return emitStatus(s).data;
  });
  r('POST', '/api/agent/disable', ({ s }) => {
    s.enabled = false;
    if (s.currentRunId) finishRun(s, 'stopped');
    return emitStatus(s).data;
  });
  r('POST', '/api/agent/stop-run', ({ s }) => {
    if (s.currentRunId) finishRun(s, 'stopped');
    return emitStatus(s).data;
  });
  r('POST', '/api/agent/wake', ({ s }) => {
    if (agentStatus(s).phase === 'idle') startNext(s);
    return emitStatus(s).data;
  });

  r('GET', '/api/campaigns', ({ s }) => s.campaigns);
  r('POST', '/api/campaigns', ({ s, body }) => {
    const c = {
      id: newId('cmp'), status: 'active', sourceUrl: null, goal: '', ctaUrl: null, notes: '', brief: null, strategy: '',
      webhookKey: newId('whk'), onboardedAt: null, lastReviewAt: null, lastLearnAt: null, createdAt: now(), updatedAt: now(),
      ...campaignFields(body, false),
    };
    s.campaigns.push(c);
    emitStatus(s);
    return c;
  });
  r('GET', '/api/campaigns/:id', ({ s, params }) => find(s.campaigns, params.id, 'Campaign'));
  r('PATCH', '/api/campaigns/:id', ({ s, params, body }) => {
    const c = Object.assign(find(s.campaigns, params.id, 'Campaign'), campaignFields(body, true), { updatedAt: now() });
    emitStatus(s);
    return c;
  });
  r('DELETE', '/api/campaigns/:id', ({ s, params }) => {
    find(s.campaigns, params.id, 'Campaign');
    s.campaigns = s.campaigns.filter((c) => c.id !== params.id);
    emitStatus(s);
    return ok;
  });
  r('POST', '/api/campaigns/:id/reonboard', ({ s, params }) => Object.assign(find(s.campaigns, params.id, 'Campaign'), { onboardedAt: null, updatedAt: now() }));
  r('GET', '/api/campaigns/:id/files', ({ s, params }) => s.files.filter((f) => f.campaignId === params.id));
  r('POST', '/api/campaigns/:id/files', ({ s, params, body }) => {
    find(s.campaigns, params.id, 'Campaign');
    const uploads = typeof body?.getAll === 'function' ? body.getAll('files').filter((f) => typeof f === 'object') : [];
    if (!uploads.length || uploads.length > 10) throw invalid('Attach between 1 and 10 files');
    const added = uploads.map((f) => ({
      id: newId('fil'), campaignId: params.id, name: f.name, mime: f.type || 'application/octet-stream', size: f.size, kind: 'upload',
      isPublic: false, hasText: /pdf|text|word|markdown/.test(f.type) || /\.(pdf|txt|md|docx)$/i.test(f.name), createdAt: now(),
    }));
    s.files.push(...added);
    return added;
  });
  r('DELETE', '/api/files/:id', ({ s, params }) => {
    find(s.files, params.id, 'File');
    s.files = s.files.filter((f) => f.id !== params.id);
    return ok;
  });
  r('GET', '/api/files/:id/download', ({ s, params }) => {
    const f = find(s.files, params.id, 'File');
    return raw(200, { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': `attachment; filename="${f.name}.txt"` }, `Mock contents of ${f.name}\n`);
  });

  r('GET', '/api/tasks', ({ s, query }) => {
    const statuses = (query.get('status') ?? '').split(',').filter(Boolean);
    const cid = query.get('campaignId');
    return s.tasks
      .filter((t) => (!cid || t.campaignId === cid) && (!statuses.length || statuses.includes(t.status)))
      .sort((a, b) => b.priority - a.priority || b.createdAt.localeCompare(a.createdAt))
      .slice(0, limitOf(query, 200));
  });
  r('POST', '/api/tasks', ({ s, body }) => {
    if (!body.campaignId || !String(body.title ?? '').trim()) throw invalid('A task needs a product and a title');
    const t = {
      id: newId('tsk'), campaignId: body.campaignId, title: String(body.title).trim(), description: body.description ?? '', kind: body.kind ?? 'other',
      status: 'todo', priority: body.priority ?? 60, createdBy: 'owner', result: null, blockedReason: null, helpRequestId: null,
      notBefore: body.notBefore ?? null, attempts: 0, createdAt: now(), updatedAt: now(), startedAt: null, finishedAt: null,
    };
    s.tasks.push(t);
    emit(s, 'task.updated', { title: `Task added: ${t.title}`, campaignId: t.campaignId, data: { task: t } });
    return t;
  });
  r('PATCH', '/api/tasks/:id', ({ s, params, body }) => {
    const t = find(s.tasks, params.id, 'Task');
    for (const k of ['title', 'description', 'kind', 'priority', 'notBefore', 'status']) if (k in body) t[k] = body[k];
    t.updatedAt = now();
    emit(s, 'task.updated', { title: `Task updated: ${t.title}`, campaignId: t.campaignId, data: { task: t } });
    return t;
  });
  r('DELETE', '/api/tasks/:id', ({ s, params }) => {
    const t = find(s.tasks, params.id, 'Task');
    s.tasks = s.tasks.filter((x) => x.id !== params.id);
    // As server/http/routes/tasks.ts: the deleted task travels with the event so open lists drop it.
    emit(s, 'task.updated', { title: `You deleted the task: ${t.title.slice(0, 120)}`, campaignId: t.campaignId, data: { task: t, deleted: true } });
    return ok;
  });
  r('GET', '/api/runs', ({ s, query }) => {
    const cid = query.get('campaignId');
    const tid = query.get('taskId');
    return s.runs.filter((x) => (!cid || x.campaignId === cid) && (!tid || x.taskId === tid)).slice(0, limitOf(query, 50));
  });
  r('GET', '/api/runs/:id', ({ s, params }) => {
    const run = find(s.runs, params.id, 'Run');
    return { run, task: s.tasks.find((t) => t.id === run.taskId) ?? null, steps: s.steps.get(run.id) ?? [] };
  });

  r('GET', '/api/events', ({ s, query }) => {
    const after = Number(query.get('afterId')) || 0;
    const before = Number(query.get('beforeId')) || Infinity;
    const cid = query.get('campaignId');
    return s.events
      .filter((e) => e.id > after && e.id < before && (!cid || e.campaignId === cid))
      .slice(-limitOf(query, 50, 200))
      .reverse();
  });

  r('GET', '/api/memories', ({ s, query }) => {
    const q = (query.get('q') ?? '').toLowerCase();
    const kind = query.get('kind');
    const cid = query.get('campaignId');
    const status = query.get('status') || 'active';
    return s.memories
      .filter((m) => (!kind || m.kind === kind) && (!cid || m.campaignId === cid || m.campaignId === null) && (status === 'all' || m.status === status))
      .filter((m) => !q || `${m.title} ${m.content} ${m.tags.join(' ')}`.toLowerCase().includes(q))
      .slice(0, limitOf(query, 200));
  });
  r('POST', '/api/memories', ({ s, body }) => {
    if (!String(body.title ?? '').trim() || !String(body.content ?? '').trim()) throw invalid('A memory needs a title and content');
    const m = {
      id: newId('mem'), campaignId: body.campaignId ?? null, kind: body.kind ?? 'note', title: body.title, content: body.content, tags: body.tags ?? [],
      source: body.source ?? null, importance: body.importance ?? 3, uses: 0, status: 'active', createdBy: 'owner', createdAt: now(), updatedAt: now(),
    };
    s.memories.unshift(m);
    emit(s, 'memory.saved', { title: `Saved ${m.kind}: ${m.title}`, data: { memory: { id: m.id, kind: m.kind, title: m.title } } });
    return m;
  });
  r('PATCH', '/api/memories/:id', ({ s, params, body }) => {
    const m = find(s.memories, params.id, 'Memory');
    for (const k of ['campaignId', 'kind', 'title', 'content', 'tags', 'source', 'importance', 'status']) if (k in body) m[k] = body[k];
    m.updatedAt = now();
    return m;
  });
  r('DELETE', '/api/memories/:id', ({ s, params }) => {
    find(s.memories, params.id, 'Memory');
    s.memories = s.memories.filter((m) => m.id !== params.id);
    return ok;
  });
  r('POST', '/api/learn', ({ s, body }) => {
    if (!body.campaignId || (!body.url && !body.topic)) throw invalid('Give a link or a topic to study');
    const t = {
      id: newId('tsk'), campaignId: body.campaignId, title: `Study: ${body.topic || body.url}`, description: body.url ?? '', kind: 'learning', status: 'todo',
      priority: 65, createdBy: 'owner', result: null, blockedReason: null, helpRequestId: null, notBefore: null, attempts: 0,
      createdAt: now(), updatedAt: now(), startedAt: null, finishedAt: null,
    };
    s.tasks.push(t);
    return t;
  });

  r('GET', '/api/help', ({ s, query }) => {
    const all = query.get('status') === 'all';
    const cid = query.get('campaignId');
    return s.help.filter((h) => (all || h.status === 'open') && (!cid || h.campaignId === cid)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  });
  const closeHelp = (s, id, status, response) => {
    const h = find(s.help, id, 'Request');
    if (h.status !== 'open') throw new HttpError(409, 'conflict', 'This request was already handled');
    Object.assign(h, { status, response, resolvedAt: now() });
    const task = h.taskId ? s.tasks.find((t) => t.id === h.taskId) : null;
    if (task?.status === 'blocked') Object.assign(task, { status: 'todo', blockedReason: null, helpRequestId: null, updatedAt: now() });
    emit(s, 'help.resolved', { level: 'success', title: `${status === 'resolved' ? 'Answered' : 'Dismissed'}: ${h.title}`, campaignId: h.campaignId, data: { help: h } });
    emitStatus(s);
    return h;
  };
  r('POST', '/api/help/:id/resolve', ({ s, params, body }) => {
    if (!String(body.response ?? '').trim()) throw invalid('Write a short answer');
    return closeHelp(s, params.id, 'resolved', String(body.response).trim());
  });
  r('POST', '/api/help/:id/dismiss', ({ s, params }) => closeHelp(s, params.id, 'dismissed', null));

  r('GET', '/api/messages', ({ s, query }) => {
    const cid = query.get('campaignId');
    const list = s.messages.filter((m) => !cid || m.campaignId === cid || m.campaignId === null);
    return list.slice(-limitOf(query, 100));
  });
  r('POST', '/api/messages', ({ s, body }) => {
    const content = String(body.content ?? '').trim();
    if (!content) throw invalid('Write a message first');
    if (content.length > 8000) throw invalid('That message is too long');
    const m = { id: newId('msg'), campaignId: body.campaignId ?? null, role: 'owner', content, createdAt: now() };
    s.messages.push(m);
    emit(s, 'message', { title: 'You sent a message', campaignId: m.campaignId, data: { message: m } });
    scheduleChatReply(s, m, s.chatDelays);
    return m;
  });
}
