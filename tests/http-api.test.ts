import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { UsageSummary } from '../shared/api';
import type { AppState, Campaign, FileMeta, HelpRequest, Lead, Memory, MetricsSummary, ModelRole, ProviderStatus, Task } from '../shared/types';
import { MODEL_ROLES } from '../shared/types';
import { ROLE_PREFERENCE } from '../server/llm/providers';
import multer from 'multer';
import { createHttpServer, type HttpServer } from '../server/http/app';
import { mapError } from '../server/http/errors';
import { LlmError } from '../server/llm/types';
import { NoProviderError } from '../server/util/errors';
import { createStubSupervisor, createTestDeps, type TestDeps } from './fakes';

const PASSWORD = 'admin-password-123';

let deps: TestDeps;
let http: HttpServer;
let base: string;
let cookie: string;
let supervisor: ReturnType<typeof createStubSupervisor>;

beforeAll(async () => {
  deps = await createTestDeps();
  deps.config.adminPassword = PASSWORD;
  supervisor = deps.supervisor as ReturnType<typeof createStubSupervisor>;
  http = createHttpServer(deps);
  base = `http://127.0.0.1:${await http.listen(0, '127.0.0.1')}`;
  const login = await call('POST', '/api/auth/login', { password: PASSWORD }, { cookie: '' });
  cookie = login.headers.getSetCookie().find((c) => c.startsWith('rm_session='))!.split(';')[0]!;
});

afterAll(async () => {
  await http.close();
  await deps.close();
});

async function call(method: string, path: string, body?: unknown, opts: { cookie?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { 'x-requested-with': 'rainmaker', cookie: opts.cookie ?? cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function json<T = any>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
  const res = await call(method, path, body);
  const data = await res.json();
  expect(res.status, `${method} ${path} → ${JSON.stringify(data)}`).toBe(status);
  return data as T;
}

const eventsOfType = async (type: string) => (await deps.repos.events.list({ types: [type] }));

describe('app state, settings, providers, agent', () => {
  it('assembles AppState with warnings', async () => {
    deps.brain.providerList = [];
    const state = await json<AppState>('GET', '/api/state');
    expect(state.appName).toBe('Rainmaker');
    expect(state.publicBaseUrl).toBe('http://localhost:5000');
    // The suite runs on in-memory PGlite, or on a real server when TEST_DATABASE_URL is set.
    const realPostgres = Boolean(process.env.TEST_DATABASE_URL?.trim());
    expect(state.storage).toEqual(realPostgres ? { kind: 'postgres', durable: true } : { kind: 'pglite', durable: false });
    expect(state.agent.phase).toBe('idle');
    expect(state.browser.mode).toBe('local');
    expect(state.providers).toHaveLength(3);
    expect(state.warnings.join('\n')).toMatch(/No AI provider key/);
    if (!realPostgres) expect(state.warnings.join('\n')).toMatch(/wiped when the app is redeployed/);
    expect(state.warnings.join('\n')).not.toMatch(/APP_SECRET/);
    deps.brain.providerList = ['google'];
    const after = await json<AppState>('GET', '/api/state');
    expect(after.warnings.join('\n')).not.toMatch(/No AI provider key/);
    const res = await call('GET', '/api/state');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('x-frame-options')).toBeNull();
  });

  it('patches settings (deep merge, validation) and wakes the supervisor', async () => {
    const wakes = supervisor.wakes;
    const s = await json('PATCH', '/api/settings', { autonomy: 'supervised', business: { businessName: 'Acme' }, models: { agent: { provider: 'google', model: 'gemini-x' } }, junk: 1 });
    expect(s.autonomy).toBe('supervised');
    expect(s.business.businessName).toBe('Acme');
    expect(s.business.email).toBe('');
    expect(s.models.agent).toEqual({ provider: 'google', model: 'gemini-x' });
    expect(s).not.toHaveProperty('junk');
    expect(supervisor.wakes).toBe(wakes + 1);
    const cleared = await json('PATCH', '/api/settings', { models: { agent: null }, notifyWebhookUrl: '' });
    expect(cleared.models).toEqual({});
    expect(cleared.notifyWebhookUrl).toBeNull();
    const bad = await json('PATCH', '/api/settings', { notifyWebhookUrl: 'http://insecure.example' }, 400);
    expect(bad.code).toBe('invalid');
    expect((await json('PATCH', '/api/settings', { dailyBudgetUsd: 'lots' }, 400)).error).toMatch(/dailyBudgetUsd/);
    expect((await json('GET', '/api/settings')).autonomy).toBe('supervised');
  });

  it('chooses who pays for the AI and keeps pins per source', async () => {
    const s = await json('PATCH', '/api/settings', { aiSource: 'replit', replitModels: { agent: { provider: 'anthropic', model: 'claude-opus-5' } } });
    expect(s.aiSource).toBe('replit');
    expect(s.replitModels).toEqual({ agent: { provider: 'anthropic', model: 'claude-opus-5' } });
    expect((await json('PATCH', '/api/settings', { aiSource: 'someone else' }, 400)).code).toBe('invalid');
    const back = await json('PATCH', '/api/settings', { aiSource: null, replitModels: { agent: null } });
    expect(back.aiSource).toBeNull();
    expect(back.replitModels).toEqual({});
    expect(await json('GET', '/api/ai')).toMatchObject({ active: 'keys', replit: { available: false } });
    expect((await json('GET', '/api/state')).ai).toMatchObject({ active: 'keys' });
    expect((await json('GET', '/api/providers/openai/models?source=nope', undefined, 400)).code).toBe('invalid');
  });

  it('sets and removes provider keys through the brain', async () => {
    const wakes = supervisor.wakes;
    const status = await json('PUT', '/api/providers/openai/key', { apiKey: 'sk-test-1234567890' });
    expect(status).toMatchObject({ id: 'openai', configured: true });
    expect(deps.brain.providerList).toContain('openai');
    expect(supervisor.wakes).toBeGreaterThan(wakes);
    expect(await json('GET', '/api/providers/openai/models')).toEqual([expect.objectContaining({ id: 'openai-agent' })]);
    expect((await json('DELETE', '/api/providers/openai/key')).configured).toBe(false);
    expect((await json('PUT', '/api/providers/nope/key', { apiKey: 'sk-test-1234567890' }, 404)).code).toBe('not_found');

    const original = deps.brain.setKey.bind(deps.brain);
    deps.brain.setKey = async () => {
      throw new LlmError('anthropic', 'auth', 'invalid x-api-key', 401);
    };
    const rejected = await json('PUT', '/api/providers/anthropic/key', { apiKey: 'sk-ant-wrong-key' }, 400);
    expect(rejected.code).toBe('provider_auth');
    expect(rejected.error).toMatch(/rejected this key/);
    deps.brain.setKey = original;
    expect((await json('GET', '/api/providers')).map((p: { id: string }) => p.id)).toEqual(['anthropic', 'openai', 'google']);
  });

  it('drives the agent switch', async () => {
    expect((await json('POST', '/api/agent/disable')).enabled).toBe(false);
    expect((await json('POST', '/api/agent/enable')).enabled).toBe(true);
    expect((await json('POST', '/api/agent/stop-run')).phase).toBeTruthy();
    const wakes = supervisor.wakes;
    await json('POST', '/api/agent/wake');
    expect(supervisor.wakes).toBe(wakes + 1);
  });
});

describe('campaigns and files', () => {
  let campaign: Campaign;

  it('creates, reads, updates, re-onboards and lists campaigns', async () => {
    const wakes = supervisor.wakes;
    campaign = await json<Campaign>('POST', '/api/campaigns', { name: 'Widget Pro', sourceUrl: 'widget.example.com', goal: 'book a demo', status: 'active' });
    expect(campaign.sourceUrl).toBe('https://widget.example.com/');
    expect(campaign.webhookKey).toHaveLength(32);
    expect(supervisor.wakes).toBe(wakes + 1);
    expect((await json('POST', '/api/campaigns', { name: '' }, 400)).code).toBe('invalid');
    expect((await json('POST', '/api/campaigns', { name: 'x', ctaUrl: 'javascript:alert(1)' }, 400)).error).toMatch(/web address/);

    expect((await json<Campaign>('GET', `/api/campaigns/${campaign.id}`)).name).toBe('Widget Pro');
    expect((await json('GET', '/api/campaigns/cmp_missing', undefined, 404)).code).toBe('not_found');

    const patched = await json<Campaign>('PATCH', `/api/campaigns/${campaign.id}`, {
      strategy: '# Plan',
      brief: { name: 'Widget Pro', oneLiner: 'Saves time', audience: ['founders'] },
      ctaUrl: null,
    });
    expect(patched.strategy).toBe('# Plan');
    expect(patched.brief?.audience).toEqual(['founders']);
    expect(patched.brief?.unknowns).toEqual([]);
    expect(patched.ctaUrl).toBeNull();

    await deps.repos.campaigns.update(campaign.id, { onboardedAt: new Date() });
    const w = supervisor.wakes;
    const re = await json<Campaign>('POST', `/api/campaigns/${campaign.id}/reonboard`);
    expect(re.onboardedAt).toBeNull();
    expect(supervisor.wakes).toBe(w + 1);

    await json('PATCH', `/api/campaigns/${campaign.id}`, { status: 'archived' });
    const list = await json<Campaign[]>('GET', '/api/campaigns');
    expect(list.find((c) => c.id === campaign.id)?.status).toBe('archived');
    const w2 = supervisor.wakes;
    await json('PATCH', `/api/campaigns/${campaign.id}`, { status: 'active' });
    expect(supervisor.wakes).toBe(w2 + 1);
  });

  it('uploads files through ingest, lists, downloads and deletes them', async () => {
    const form = new FormData();
    form.append('files', new Blob(['hello pricing'], { type: 'text/plain' }), 'notes.txt');
    form.append('files', new Blob([Buffer.from([1, 2, 3])], { type: 'application/octet-stream' }), 'Résumé café.bin');
    const res = await fetch(`${base}/api/campaigns/${campaign.id}/files`, { method: 'POST', headers: { cookie, 'x-requested-with': 'rainmaker' }, body: form });
    const files = (await res.json()) as FileMeta[];
    expect(res.status).toBe(200);
    expect(files.map((f) => f.name)).toEqual(['notes.txt', 'Résumé café.bin']);
    expect(files[0]!.hasText).toBe(true);
    expect((await json<FileMeta[]>('GET', `/api/campaigns/${campaign.id}/files`)).length).toBe(2);

    const dl = await call('GET', `/api/files/${files[0]!.id}/download`);
    expect(dl.status).toBe(200);
    expect(await dl.text()).toBe('hello pricing');
    expect(dl.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(dl.headers.get('x-content-type-options')).toBe('nosniff');

    const empty = await fetch(`${base}/api/campaigns/${campaign.id}/files`, { method: 'POST', headers: { cookie, 'x-requested-with': 'rainmaker' }, body: new FormData() });
    expect(empty.status).toBe(400);
    const tooMany = new FormData();
    for (let i = 0; i < 11; i++) tooMany.append('files', new Blob(['x'], { type: 'text/plain' }), `f${i}.txt`);
    const rejected = await fetch(`${base}/api/campaigns/${campaign.id}/files`, { method: 'POST', headers: { cookie, 'x-requested-with': 'rainmaker' }, body: tooMany });
    expect(rejected.status).toBe(400);
    const unknown = await fetch(`${base}/api/campaigns/cmp_nope/files`, { method: 'POST', headers: { cookie, 'x-requested-with': 'rainmaker' }, body: form });
    expect(unknown.status).toBe(404);

    expect(await json('DELETE', `/api/files/${files[1]!.id}`)).toEqual({ ok: true });
    expect((await call('GET', `/api/files/${files[1]!.id}/download`)).status).toBe(404);
  });

  it('deletes a campaign', async () => {
    const doomed = await json<Campaign>('POST', '/api/campaigns', { name: 'Doomed' });
    expect(await json('DELETE', `/api/campaigns/${doomed.id}`)).toEqual({ ok: true });
    expect((await call('GET', `/api/campaigns/${doomed.id}`)).status).toBe(404);
  });

  it('manages tasks, emits task.updated and shows run details', async () => {
    const wakes = supervisor.wakes;
    const task = await json<Task>('POST', '/api/tasks', { campaignId: campaign.id, title: 'Write landing page', priority: 80, kind: 'content' });
    expect(task).toMatchObject({ createdBy: 'owner', priority: 80, kind: 'content', status: 'todo' });
    expect(supervisor.wakes).toBe(wakes + 1);
    expect((await eventsOfType('task.updated'))[0]?.data).toMatchObject({ task: { id: task.id } });
    expect((await json('POST', '/api/tasks', { campaignId: 'cmp_missing', title: 'x' }, 404)).code).toBe('not_found');
    expect((await json('POST', '/api/tasks', { campaignId: campaign.id, title: 'x', kind: 'bogus' }, 400)).code).toBe('invalid');

    const done = await json<Task>('PATCH', `/api/tasks/${task.id}`, { status: 'done', notBefore: null });
    expect(done.status).toBe('done');
    expect(done.finishedAt).not.toBeNull();
    const list = await json<Task[]>('GET', `/api/tasks?campaignId=${campaign.id}&status=done,todo&limit=5`);
    expect(list.map((t) => t.id)).toContain(task.id);
    expect((await call('GET', '/api/tasks?status=weird')).status).toBe(400);

    const run = await deps.repos.runs.create({ campaignId: campaign.id, taskId: task.id, kind: 'task', title: 'Run it' });
    await deps.repos.runs.addStep({ runId: run.id, index: 1, note: 'opened the site', actions: [{ tool: 'navigate', args: { url: 'https://a.test' }, ok: true, result: 'ok' }] });
    const detail = await json('GET', `/api/runs/${run.id}`);
    expect(detail.run.id).toBe(run.id);
    expect(detail.task.id).toBe(task.id);
    expect(detail.steps).toHaveLength(1);
    expect((await json('GET', `/api/runs?taskId=${task.id}`)).length).toBe(1);

    expect(await json('DELETE', `/api/tasks/${task.id}`)).toEqual({ ok: true });
    expect((await call('PATCH', `/api/tasks/${task.id}`, { title: 'gone' })).status).toBe(404);
  });

  it('manages memories and queues learning tasks', async () => {
    const mem = await json<Memory>('POST', '/api/memories', { campaignId: campaign.id, kind: 'fact', title: 'Owner prefers email', content: 'Reach out by email first.', tags: ['Contact'] });
    expect(mem).toMatchObject({ createdBy: 'owner', tags: ['contact'], status: 'active' });
    expect((await eventsOfType('memory.saved'))[0]?.data).toEqual({ memory: { id: mem.id, kind: 'fact', title: 'Owner prefers email' } });
    await json('POST', '/api/memories', { campaignId: null, kind: 'playbook', title: 'Value equation', content: 'Dream outcome times likelihood.' });

    expect((await json<Memory[]>('GET', `/api/memories?campaignId=${campaign.id}&kind=fact`)).map((m) => m.id)).toEqual([mem.id]);
    expect((await json<Memory[]>('GET', '/api/memories?q=email')).map((m) => m.id)).toContain(mem.id);
    expect((await json<Memory[]>('GET', '/api/memories?campaignId=global')).every((m) => m.campaignId === null)).toBe(true);

    const archived = await json<Memory>('PATCH', `/api/memories/${mem.id}`, { status: 'archived', importance: 5 });
    expect(archived).toMatchObject({ status: 'archived', importance: 5 });
    expect((await json<Memory[]>('GET', '/api/memories?status=archived&q=email')).map((m) => m.id)).toEqual([mem.id]);
    expect(await json('DELETE', `/api/memories/${mem.id}`)).toEqual({ ok: true });
    expect((await json('POST', '/api/memories', { kind: 'nope', title: 't', content: 'c' }, 400)).code).toBe('invalid');

    const wakes = supervisor.wakes;
    const learn = await json<Task>('POST', '/api/learn', { campaignId: campaign.id, url: 'https://www.youtube.com/watch?v=abc', topic: 'cold outreach' });
    expect(learn).toMatchObject({ kind: 'learning', priority: 70, createdBy: 'owner' });
    expect(learn.description).toMatch(/watch_youtube/);
    expect(learn.description).toMatch(/playbook/);
    expect(supervisor.wakes).toBe(wakes + 1);
    expect((await json('POST', '/api/learn', { campaignId: campaign.id }, 400)).error).toMatch(/URL or a topic/);
  });

  it('resolves and dismisses help requests with side effects', async () => {
    const a = await deps.repos.help.create({ campaignId: campaign.id, kind: 'login', title: 'Sign in to Reddit', options: ['Done'] });
    const b = await deps.repos.help.create({ campaignId: campaign.id, kind: 'approval', title: 'Post this?' });
    expect((await json<HelpRequest[]>('GET', '/api/help')).map((h) => h.id).sort()).toEqual([a.id, b.id].sort());

    deps.browser.setControl('human');
    const resolved = await json<HelpRequest>('POST', `/api/help/${a.id}/resolve`, { response: 'Signed in' });
    expect(resolved).toMatchObject({ status: 'resolved', response: 'Signed in' });
    expect(deps.browser.control()).toBe('agent');
    const dismissed = await json<HelpRequest>('POST', `/api/help/${b.id}/dismiss`);
    expect(dismissed.status).toBe('dismissed');
    expect(supervisor.closedHelp.map((h) => (h as HelpRequest).id)).toEqual([a.id, b.id]);
    const events = await eventsOfType('help.resolved');
    expect(events.map((e) => (e.data.help as HelpRequest).id)).toEqual([b.id, a.id]);

    expect((await json('POST', `/api/help/${a.id}/resolve`, { response: 'again' }, 409)).code).toBe('conflict');
    expect((await json('POST', '/api/help/hlp_missing/dismiss', undefined, 404)).code).toBe('not_found');
    expect((await json<HelpRequest[]>('GET', '/api/help?status=all')).length).toBe(2);
  });

  it('stores owner messages, emits them and tells the supervisor', async () => {
    const msg = await json('POST', '/api/messages', { campaignId: campaign.id, content: '  Focus on LinkedIn this week  ' });
    expect(msg).toMatchObject({ role: 'owner', content: 'Focus on LinkedIn this week', campaignId: campaign.id });
    expect(supervisor.ownerMessages).toEqual([msg]);
    expect((await eventsOfType('message'))[0]?.data).toEqual({ message: msg });
    await deps.repos.messages.add({ campaignId: campaign.id, role: 'agent', content: 'On it.' });
    const thread = await json('GET', `/api/messages?campaignId=${campaign.id}`);
    expect(thread.map((m: { role: string }) => m.role)).toEqual(['owner', 'agent']);
    expect((await json('POST', '/api/messages', { campaignId: null, content: '' }, 400)).code).toBe('invalid');
  });

  it('serves leads, CSV export, conversions, pages and links', async () => {
    const lead = await deps.repos.leads.create({ campaignId: campaign.id, name: 'Ann', email: 'ann@example.com', message: '=HYPERLINK("x")', source: 'lp', data: { company: 'Acme, Inc' } });
    const patched = await json<Lead>('PATCH', `/api/leads/${lead.id}`, { status: 'qualified', notes: 'warm', value: 500 });
    expect(patched).toMatchObject({ status: 'qualified', notes: 'warm', value: 500 });
    expect((await json<Lead[]>('GET', `/api/leads?campaignId=${campaign.id}&status=qualified`)).length).toBe(1);

    const csv = await call('GET', `/api/leads/export.csv?campaignId=${campaign.id}`);
    expect(csv.headers.get('content-type')).toMatch(/^text\/csv/);
    expect(csv.headers.get('content-disposition')).toMatch(/^attachment; filename="?leads-\d{4}-\d{2}-\d{2}\.csv"?$/);
    const bytes = Buffer.from(await csv.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = bytes.subarray(3).toString('utf8');
    expect(text.split('\r\n')[0]).toBe('created_at,name,email,phone,message,status,value,source,notes,campaign_id,lead_id,extra_fields');
    expect(text).toContain(`'=HYPERLINK(""x"")`);
    expect(text).toContain('"{""company"":""Acme, Inc""}"');

    const conv = await json('POST', '/api/conversions', { campaignId: campaign.id, leadId: lead.id, amount: 99, currency: 'eur', note: 'paid' });
    expect(conv).toMatchObject({ amount: 99, currency: 'EUR', source: 'manual', leadId: lead.id });
    const other = await json<Campaign>('POST', '/api/campaigns', { name: 'Other' });
    expect((await json('POST', '/api/conversions', { campaignId: other.id, leadId: lead.id }, 400)).code).toBe('invalid');

    const metrics = await json('GET', `/api/metrics?campaignId=${campaign.id}&days=7`);
    expect(metrics.days).toBe(7);
    expect(metrics.totals.conversions).toBe(1);

    const page = await deps.repos.pages.create({ campaignId: campaign.id, slug: 'widget-pro', title: 'Widget Pro', html: '<html><body>Hi</body></html>' });
    expect((await json('GET', `/api/pages?campaignId=${campaign.id}`))[0].url).toBe('http://localhost:5000/p/widget-pro');
    expect((await json('GET', `/api/pages/${page.id}`)).html).toContain('Hi');
    const published = await json('PATCH', `/api/pages/${page.id}`, { status: 'published', title: 'Widget Pro!' });
    expect(published).toMatchObject({ status: 'published', title: 'Widget Pro!' });
    expect((await eventsOfType('page.saved'))[0]?.data.page).not.toHaveProperty('html');
    expect((await json('PATCH', `/api/pages/${page.id}`, { html: 'x'.repeat(400 * 1024 + 1) }, 400)).error).toMatch(/400 KB/);

    const link = await deps.repos.links.create({ campaignId: campaign.id, targetUrl: 'https://widget.example.com', channel: 'Reddit' });
    expect((await json('GET', `/api/links?campaignId=${campaign.id}`))[0]).toMatchObject({ code: link.code, channel: 'reddit' });
    expect(await json('DELETE', `/api/links/${link.id}`)).toEqual({ ok: true });
    expect(await json('DELETE', `/api/pages/${page.id}`)).toEqual({ ok: true });
    expect(await json('DELETE', `/api/leads/${lead.id}`)).toEqual({ ok: true });
  });

  it('keeps account passwords write-only except for reveal', async () => {
    const acc = await json('POST', '/api/accounts', { site: 'https://www.Facebook.com/login', username: 'acme', password: 'hunter2-secret', label: 'Page' });
    expect(acc).toMatchObject({ site: 'facebook.com', username: 'acme', hasPassword: true, createdBy: 'owner' });
    expect(JSON.stringify(await json('GET', '/api/accounts'))).not.toContain('hunter2');
    const kept = await json('PATCH', `/api/accounts/${acc.id}`, { notes: 'main page', password: '' });
    expect(kept.hasPassword).toBe(true);
    expect(await json('POST', `/api/accounts/${acc.id}/reveal`)).toEqual({ username: 'acme', password: 'hunter2-secret' });
    await json('PATCH', `/api/accounts/${acc.id}`, { password: 'new-secret-1' });
    expect((await json('POST', `/api/accounts/${acc.id}/reveal`)).password).toBe('new-secret-1');
    expect((await json('PATCH', `/api/accounts/${acc.id}`, { password: null })).hasPassword).toBe(false);
    expect((await json('POST', '/api/accounts', { site: 'not a domain!', username: 'x' }, 400)).code).toBe('invalid');
    expect(await json('DELETE', `/api/accounts/${acc.id}`)).toEqual({ ok: true });
    expect((await json('POST', `/api/accounts/${acc.id}/reveal`, undefined, 404)).code).toBe('not_found');
  });
});

describe('browser and activity', () => {
  it('controls the browser', async () => {
    expect((await json('GET', '/api/browser')).control).toBe('agent');
    expect((await json('POST', '/api/browser/control', { control: 'human' })).control).toBe('human');
    expect(deps.browser.control()).toBe('human');
    expect((await json('POST', '/api/browser/control', { control: 'agent' })).control).toBe('agent');
    expect((await json('POST', '/api/browser/control', { control: 'robot' }, 400)).code).toBe('invalid');
    expect((await json('POST', '/api/browser/restart')).running).toBe(true);
    deps.browser.url = 'https://logged-in.example';
    await json('POST', '/api/browser/clear');
    expect(deps.browser.url).toBe('about:blank');
  });

  it('lists events newest first with cursors', async () => {
    const e1 = await deps.bus.emit({ type: 'log', title: 'first' });
    const e2 = await deps.bus.emit({ type: 'log', title: 'second' });
    const after = await json('GET', `/api/events?afterId=${e1.id - 1}`);
    expect(after.slice(0, 2).map((e: { id: number }) => e.id)).toEqual([e2.id, e1.id]);
    expect((await json('GET', `/api/events?beforeId=${e2.id}&limit=1`))[0].id).toBe(e1.id);
    expect((await call('GET', '/api/events?limit=abc')).status).toBe(400);
  });

  it('maps errors to ApiError and hides internals', async () => {
    const malformed = await fetch(`${base}/api/campaigns`, { method: 'POST', headers: { cookie, 'x-requested-with': 'rainmaker', 'content-type': 'application/json' }, body: '{"name":' });
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).code).toBe('invalid');
    const big = await fetch(`${base}/api/messages`, { method: 'POST', headers: { cookie, 'x-requested-with': 'rainmaker', 'content-type': 'application/json' }, body: JSON.stringify({ content: 'x'.repeat(2.1 * 1024 * 1024) }) });
    expect(big.status).toBe(413);
    expect((await json('GET', '/api/does-not-exist', undefined, 404)).code).toBe('not_found');

    const original = deps.supervisor.status;
    deps.supervisor.status = async () => {
      throw new Error('secret internal detail');
    };
    const res = await call('GET', '/api/state');
    deps.supervisor.status = original;
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Something went wrong on the server', code: 'internal' });
  });

  it('maps library errors to the right statuses', () => {
    expect(mapError(new multer.MulterError('LIMIT_FILE_SIZE', 'files'))).toMatchObject({ status: 413, body: { code: 'too_large' } });
    expect(mapError(new NoProviderError())).toMatchObject({ status: 400, body: { code: 'no_provider' } });
    expect(mapError(new LlmError('google', 'rate_limit', '429'))).toMatchObject({ status: 400, body: { code: 'provider_error' } });
    expect(mapError(new LlmError('google', 'rate_limit', '429')).body.error).toMatch(/rate-limiting/);
    expect(mapError(new Error('boom'))).toMatchObject({ status: 500, unexpected: true });
  });
});

describe('settings follow-ups: webhook test, usage, provider preference, revenue per currency', () => {
  it('sends a test notification through the outbound guard and reports the outcome in words', async () => {
    await json('PATCH', '/api/settings', { notifyWebhookUrl: '' });
    const none = await json('POST', '/api/settings/notify-test', undefined, 400);
    expect(none).toEqual({ code: 'invalid', error: expect.stringMatching(/Save a notification webhook address first/) });

    await json('PATCH', '/api/settings', { notifyWebhookUrl: 'https://127.0.0.1:9/services/T000/B000/hook-secret-part' });
    const refused = await json('POST', '/api/settings/notify-test');
    expect(refused).toEqual({ ok: false, status: null, message: expect.stringMatching(/^Not sent: 127\.0\.0\.1 is a private address/) });
    expect(JSON.stringify(refused)).not.toContain('hook-secret-part');

    expect((await call('POST', '/api/settings/notify-test', undefined, { cookie: '' })).status).toBe(401);
    const noCsrf = await fetch(`${base}/api/settings/notify-test`, { method: 'POST', headers: { cookie } });
    expect(noCsrf.status).toBe(403);
    await json('PATCH', '/api/settings', { notifyWebhookUrl: null });
  });

  it('reads AI usage per provider, model, role and billing source', async () => {
    await deps.repos.usage.add({ provider: 'anthropic', model: 'claude-big', role: 'agent', inputTokens: 1000, cachedTokens: 200, outputTokens: 300, costUsd: 0.5 });
    await deps.repos.usage.add({ provider: 'anthropic', model: 'claude-big', role: 'agent', inputTokens: 500, outputTokens: 100, costUsd: 0.25 });
    await deps.repos.usage.add({ provider: 'google', model: 'gemini-flash', role: 'fast', inputTokens: 50, outputTokens: 10, costUsd: 0.01 });
    await deps.repos.usage.add({ provider: 'google', model: 'gemini-image', role: 'image', inputTokens: 0, outputTokens: 0, costUsd: 0.04 });
    // Billed through Replit AI: its own row, even for the same model and role.
    await deps.repos.usage.add({ provider: 'google', model: 'gemini-flash', role: 'fast', inputTokens: 5, outputTokens: 1, costUsd: 0.002, billing: 'replit' });
    // Older than the window: not counted.
    await deps.db.query(
      `INSERT INTO usage (ts, provider, model, role, input_tokens, output_tokens, cost_usd) VALUES (now() - interval '40 days', 'openai', 'gpt-old', 'agent', 9, 9, 9)`,
    );
    const usage = await json<UsageSummary>('GET', '/api/usage?days=30');
    expect(usage.days).toBe(30);
    expect(Date.now() - Date.parse(usage.since)).toBeLessThan(30 * 86_400_000);
    expect(usage.rows.slice(0, 3)).toEqual([
      { provider: 'anthropic', model: 'claude-big', role: 'agent', calls: 2, inputTokens: 1500, cachedTokens: 200, outputTokens: 400, costUsd: 0.75, billing: 'keys' },
      { provider: 'google', model: 'gemini-image', role: 'image', calls: 1, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0.04, billing: 'keys' },
      { provider: 'google', model: 'gemini-flash', role: 'fast', calls: 1, inputTokens: 50, cachedTokens: 0, outputTokens: 10, costUsd: 0.01, billing: 'keys' },
    ]);
    expect(usage.rows[3]).toEqual({ provider: 'google', model: 'gemini-flash', role: 'fast', calls: 1, inputTokens: 5, cachedTokens: 0, outputTokens: 1, costUsd: 0.002, billing: 'replit' });
    expect(usage.bySource?.replit).toBeCloseTo(0.002, 9);
    expect(usage.bySource?.keys).toBeCloseTo(0.8, 9);
    expect(usage.rows.some((r) => r.model === 'gpt-old')).toBe(false);
    expect(usage.totals.calls).toBe(usage.rows.reduce((a, r) => a + r.calls, 0));
    expect(usage.totals.costUsd).toBeCloseTo(usage.rows.reduce((a, r) => a + r.costUsd, 0), 9);
    expect((await json<UsageSummary>('GET', '/api/usage')).days).toBe(30);
    expect((await json<UsageSummary>('GET', '/api/usage?days=9999')).days).toBe(365);
    expect((await json<UsageSummary>('GET', '/api/usage?days=1')).rows.some((r) => r.model === 'claude-big')).toBe(true);
    expect((await json<UsageSummary>('GET', '/api/usage?days=365')).rows.some((r) => r.model === 'gpt-old')).toBe(true);
    expect((await json('GET', '/api/usage?days=soon', undefined, 400)).code).toBe('invalid');
    expect((await call('GET', '/api/usage', undefined, { cookie: '' })).status).toBe(401);
  });

  it('exposes the automatic model order with each provider', async () => {
    const providers = await json<ProviderStatus[]>('GET', '/api/providers');
    const order = (role: ModelRole) =>
      providers.filter((p) => p.preference[role] !== undefined).sort((a, b) => a.preference[role]! - b.preference[role]!).map((p) => p.id);
    for (const role of MODEL_ROLES) expect(order(role), role).toEqual(ROLE_PREFERENCE[role]);
    expect(providers.find((p) => p.id === 'anthropic')!.preference.image).toBeUndefined();
    expect((await json<AppState>('GET', '/api/state')).providers[0]!.preference).toEqual(providers[0]!.preference);
  });

  it('breaks revenue down per currency and keeps the plain total', async () => {
    const shop = await json<Campaign>('POST', '/api/campaigns', { name: 'Currency shop' });
    await json('POST', '/api/conversions', { campaignId: shop.id, amount: 100, currency: 'eur' });
    await json('POST', '/api/conversions', { campaignId: shop.id, amount: 50, currency: 'EUR' });
    await json('POST', '/api/conversions', { campaignId: shop.id, amount: 20, currency: 'USD' });
    await json('POST', '/api/conversions', { campaignId: shop.id, amount: null, currency: 'GBP' });
    const prev = await deps.repos.conversions.add({ campaignId: shop.id, amount: 30, currency: 'USD' });
    await deps.db.query(`UPDATE conversions SET created_at = now() - interval '10 days' WHERE id = $1`, [prev.id]);
    const m = await json<MetricsSummary>('GET', `/api/metrics?campaignId=${shop.id}&days=7`);
    expect(m.totals.revenue).toBe(170);
    expect(m.totals.conversions).toBe(4);
    expect(m.previous.revenue).toBe(30);
    expect(m.revenueByCurrency).toEqual([
      { currency: 'EUR', revenue: 150, conversions: 2, previousRevenue: 0 },
      { currency: 'USD', revenue: 20, conversions: 1, previousRevenue: 30 },
      { currency: 'GBP', revenue: 0, conversions: 1, previousRevenue: 0 },
    ]);
    const all = await json<MetricsSummary>('GET', '/api/metrics?days=7');
    expect(all.revenueByCurrency.find((r) => r.currency === 'EUR')).toMatchObject({ revenue: 249, conversions: 3 });
  });

  it('creates an account with password null, and clears one with null', async () => {
    const acc = await json('POST', '/api/accounts', { site: 'reddit.com', username: 'acme', password: null });
    expect(acc.hasPassword).toBe(false);
    const withPw = await json('PATCH', `/api/accounts/${acc.id}`, { password: 'pw-123456' });
    expect(withPw.hasPassword).toBe(true);
    expect((await json('PATCH', `/api/accounts/${acc.id}`, { password: '' })).hasPassword).toBe(true);
    expect((await json('PATCH', `/api/accounts/${acc.id}`, { password: null })).hasPassword).toBe(false);
    await json('DELETE', `/api/accounts/${acc.id}`);
  });
});
