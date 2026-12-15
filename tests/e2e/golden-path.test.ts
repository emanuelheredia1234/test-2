import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountEntry, AgentEvent, Campaign, FileMeta, LandingPage, Lead, MetricsSummary, ProviderStatus, Run, Task, TrackedLink } from '../../shared/types';
import type { RunDetail } from '../../shared/api';
import { BUSINESS, BUSINESS_FACTS } from './fixtures/business';
import { buildPdf } from './fixtures/documents';
import type { MurmurPost } from './fixtures/social';
import { CHROMIUM_AVAILABLE, startE2E, type E2E, type EventCollector } from './harness';
import { RequestView, type RecordedCall } from './scripted-provider';

/**
 * The golden path, end to end on the real stack: first run → provider key → campaign with website + files →
 * onboarding → a browser task on a third-party site (sign up, log in, landing page, tracked link, post, memory) →
 * a buyer clicks the tracked link and leaves a lead → a sale arrives through the webhook.
 */

const PASSWORD = 'correct horse battery staple';
const API_KEY = 'sk-ant-e2e-0123456789abcdefSECRETKEY';
const DISPLAY_NAME = 'Larkspur';
const BUYER = { name: 'Dana Whitfield', email: 'dana@pawsandpaths.example', message: 'I walk 25 dogs a week. Does Larkspur handle recurring bookings?' };
const SALE_USD = 228;

/** Facts that only exist in the uploaded files (asserted in what the model was shown). */
const FILE_FACTS = {
  text: 'Our best customers are walkers with 15 to 40 regular clients',
  pdf: 'Route Planner add-on costs 7 dollars per month',
};

const LANDING_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Larkspur for dog walkers</title></head>
<body>
  <main>
    <h1>Spend your day walking dogs, not chasing invoices</h1>
    <p>Online booking, Walk Report Cards and automatic invoicing for independent dog walkers. Start a 14-day free trial, no card required.</p>
    <form data-lead-form>
      <label>Name <input name="name" autocomplete="name"></label>
      <label>Email <input name="email" type="email" autocomplete="email"></label>
      <label>Anything we should know? <textarea name="message"></textarea></label>
      <button type="submit">Send me a trial invite</button>
    </form>
    <p data-thanks style="display:none" id="thanks">Thanks! We will email your trial invite today.</p>
  </main>
</body>
</html>`;

const BRIEF = {
  name: 'Larkspur',
  oneLiner: 'Booking and billing app for independent dog walkers',
  description: 'Clients book walks from a shared link, walkers see their week on the phone, invoices go out automatically every Friday.',
  category: 'Business software for pet-care services',
  audience: ['Independent dog walkers with 15 to 40 regular clients', 'Small dog-walking teams of up to 3 walkers'],
  painPoints: ['Back-and-forth texts to schedule walks', 'Chasing unpaid invoices'],
  benefits: ['Saves around four hours of admin a week (2024 survey of 212 walkers)'],
  features: ['Online booking', 'Walk Report Cards', 'Automatic invoicing every Friday', 'Client portal', 'Route Planner add-on'],
  pricing: 'Solo $19/month (1 walker, 40 clients); Pack $39/month (3 walkers); Route Planner add-on $7/month',
  offer: '14-day free trial, no card required',
  proof: ['More than 1,800 walkers in the US and Canada'],
  objections: [{ objection: 'My clients will not install an app', answer: 'Clients never need to download an app; they book from a link.' }],
  differentiators: ['Walk Report Cards that clients share'],
  tone: 'Friendly and practical',
  keywords: ['dog walking software', 'dog walker booking app'],
  constraints: ['Do not promise discounts that are not on the website'],
  unknowns: ['Is there an annual plan?'],
};

const STRATEGY = `## Strategy
- Segment: independent dog walkers with 15-40 clients.
- Offer: 14-day free trial, no card required.
- Channel 1: the Murmur small-business community (value-first posts with a tracked link).
- Metric: trial sign-ups from the landing page; target 10 in month one.`;

const TASK_TITLE = 'Launch Larkspur on the Murmur community';

const isRun = (kind: string, title?: string) => (v: RequestView) => v.runKind === kind && (!title || (v.runTitle ?? '').includes(title));

function describeCall(c: RecordedCall): string {
  const v = new RequestView(c.req);
  return `${c.kind} ${v.runKind ?? ''} ${v.runTitle ?? v.system.slice(0, 80)} step ${v.step ?? '-'}`;
}

function indexOf(events: AgentEvent[], predicate: (e: AgentEvent) => boolean, label: string): number {
  const i = events.findIndex(predicate);
  if (i < 0) throw new Error(`no event: ${label}\nseen: ${events.map((e) => `${e.type}:${e.title}`).join('\n')}`);
  return i;
}

describe.skipIf(!CHROMIUM_AVAILABLE)('golden path on the real stack', () => {
  let h: E2E;
  let sse: EventCollector;
  let campaign: Campaign;
  let accountPassword = '';
  let trackedUrl = '';
  let landingUrl = '';

  beforeAll(async () => {
    h = await startE2E();
  }, 120_000);

  afterAll(async () => {
    await h?.stop();
  }, 120_000);

  it('1. first run: the setup code from the log creates the password; a wrong code is refused', async () => {
    const state = await h.api.get<{ configured: boolean; authenticated: boolean; setupCodeRequired: boolean }>('/api/auth/state');
    expect(state).toMatchObject({ configured: false, authenticated: false, setupCodeRequired: true });
    expect((await h.api.request('GET', '/api/state')).status).toBe(401);

    const wrong = await h.api.request('POST', '/api/auth/setup', { setupCode: 'AAAAA-AAAAA', password: PASSWORD });
    expect(wrong.status).toBe(401);
    expect(h.api.cookie).toBeNull();

    const code = h.setupCode();
    expect(code).toMatch(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
    expect(await h.setup(PASSWORD)).toMatchObject({ configured: true, authenticated: true });
    // The code is single-use: a second setup is refused.
    expect((await h.api.request('POST', '/api/auth/setup', { setupCode: code, password: 'another password' })).status).toBe(409);

    await h.api.post('/api/auth/logout');
    h.api.cookie = null;
    expect((await h.api.request('POST', '/api/auth/login', { password: 'wrong password' })).status).toBe(401);
    expect(await h.login(PASSWORD)).toMatchObject({ authenticated: true });
    expect(h.api.cookie).toMatch(/^rm_session=/);

    sse = await h.events();
  });

  it('2. the owner saves a provider key; it is validated and stored encrypted', async () => {
    const rejected = await h.api.request('PUT', '/api/providers/anthropic/key', { apiKey: 'not-a-real-key' });
    expect(rejected.status).toBe(400);
    expect(h.llm.validations.rejected).toBe(1);

    const status = await h.api.put<ProviderStatus>('/api/providers/anthropic/key', { apiKey: API_KEY });
    expect(status).toMatchObject({ id: 'anthropic', configured: true, source: 'app', keyHint: API_KEY.slice(-4) });
    expect(h.llm.validations.accepted).toBe(1);
    const providers = await h.api.get<ProviderStatus[]>('/api/providers');
    expect(providers.find((p) => p.id === 'anthropic')).toMatchObject({ configured: true });

    const dump = await h.dbText();
    expect(dump).toContain('key:anthropic');
    expect(dump).not.toContain(API_KEY);
    expect(dump).not.toContain(API_KEY.slice(8, 30));
    expect(h.logs.join('\n')).not.toContain(API_KEY);
    expect(JSON.stringify(sse.events)).not.toContain(API_KEY);
  });

  it('3. the owner creates a campaign from the website, uploads files and activates it', async () => {
    // The business identity the agent signs up with, and responsive settings.
    await h.api.patch('/api/settings', { business: { businessName: 'Larkspur Software LLC', email: BUSINESS.email, website: h.sites.business.url('/') } });

    campaign = await h.api.post<Campaign>('/api/campaigns', {
      name: 'Larkspur',
      sourceUrl: h.sites.business.url('/'),
      goal: 'A dog walker starts a free trial',
      ctaUrl: h.sites.business.url('/pricing'),
      notes: 'Focus on solo walkers first.',
      status: 'draft',
    });
    expect(campaign).toMatchObject({ status: 'draft', onboardedAt: null, brief: null });

    const files = await h.api.upload<FileMeta[]>(`/api/campaigns/${campaign.id}/files`, [
      {
        name: 'sales-notes.txt',
        mime: 'text/plain',
        data: Buffer.from(`Larkspur sales notes\n\n${FILE_FACTS.text}. They usually run their business alone and invoice by hand.\n`),
      },
      { name: 'one-pager.pdf', mime: 'application/pdf', data: buildPdf([['Larkspur one-pager', FILE_FACTS.pdf, 'Optimises the order of the day s walks']]) },
    ]);
    expect(files.map((f) => [f.name, f.kind, f.hasText, f.isPublic])).toEqual([
      ['sales-notes.txt', 'upload', true, false],
      ['one-pager.pdf', 'upload', true, false],
    ]);
    expect(await h.api.get<FileMeta[]>(`/api/campaigns/${campaign.id}/files`)).toHaveLength(2);

    // Script the model for onboarding before the campaign becomes active.
    h.llm.json('product brief', BRIEF, { match: (v) => v.system.includes('product brief') });
    h.llm.steps(isRun('onboard'), [
      {
        name: 'onboard: strategy, tasks, kickoff',
        reply: (v) => {
          expect(v.system).toContain('Larkspur');
          return [
            { name: 'update_strategy', args: { strategy: STRATEGY } },
            {
              name: 'add_task',
              args: {
                title: TASK_TITLE,
                description: `Create the Murmur account at ${h.sites.social.url('/')}, publish the landing page with a lead form, create a tracked link for channel "murmur" and post an introduction with the link.`,
                kind: 'publish',
                priority: 90,
              },
            },
            { name: 'add_task', args: { title: 'Answer replies on Murmur', description: 'Check replies to the launch post and answer questions.', kind: 'engage', priority: 40, delay_hours: 48 } },
            { name: 'message_owner', args: { content: 'Kickoff: I will start on the Murmur community. Question: is there an annual plan?' } },
          ];
        },
      },
      { name: 'onboard: finish', reply: [{ name: 'finish', args: { status: 'done', summary: 'Strategy written and 2 tasks created.' } }] },
    ]);

    await h.api.post('/api/agent/enable');
    campaign = await h.api.patch<Campaign>(`/api/campaigns/${campaign.id}`, { status: 'active' });
    expect(campaign.status).toBe('active');
  });

  it('4. the supervisor onboards the campaign from the website and the files', async () => {
    campaign = await h.waitFor(
      async () => {
        const c = await h.api.get<Campaign>(`/api/campaigns/${campaign.id}`);
        return c.onboardedAt ? c : null;
      },
      { timeout: 120_000, message: () => `onboarding; pending script: ${h.llm.pending.join(', ')}` },
    );
    expect(campaign.brief).toMatchObject({ name: 'Larkspur', pricing: BRIEF.pricing });
    expect(campaign.strategy).toContain('Murmur');

    // The brief request really carried the crawled website and both files.
    const [briefCall] = h.llm.requests('json', (v) => v.system.includes('product brief'));
    expect(briefCall).toBeDefined();
    for (const fact of [...Object.values(BUSINESS_FACTS), ...Object.values(FILE_FACTS)]) expect(briefCall!.text).toContain(fact);
    expect(h.sites.business.hits).toEqual(expect.arrayContaining(['GET /', 'GET /pricing', 'GET /about', 'GET /faq']));

    // The onboarding run saw the brief in its system prompt and the documents in its objective.
    const onboarding = h.llm.requests('tools', isRun('onboard'));
    expect(onboarding).toHaveLength(2);
    expect(onboarding[0]!.system).toContain(BRIEF.pricing);
    expect(onboarding[0]!.stable[0]).toContain('Documents from the owner: 2');

    const tasks = await h.api.get<Task[]>(`/api/tasks?campaignId=${campaign.id}`);
    expect(tasks.map((t) => t.title).sort()).toEqual(['Answer replies on Murmur', TASK_TITLE].sort());
    const messages = await h.api.get<{ role: string; content: string }[]>(`/api/messages?campaignId=${campaign.id}`);
    expect(messages.some((m) => m.role === 'agent' && m.content.includes('Kickoff'))).toBe(true);
  });

  it('5. the agent works the task in its real browser: sign up, log in, landing page, tracked link, post, memory', async () => {
    const social = h.sites.social;
    const task = isRun('task', TASK_TITLE);
    let accountId = '';
    h.llm.steps(task, [
      { name: 'open Murmur', reply: [{ name: 'navigate', args: { url: social.url('/'), note: 'open the community' } }] },
      {
        name: 'go to sign-up',
        reply: (v) => {
          expect(v.url).toBe(social.url('/'));
          expect(v.hasImage).toBe(true);
          return [{ name: 'click', args: { index: v.element(/"Sign up"/), note: 'open the sign-up form' } }];
        },
      },
      {
        name: 'fill the sign-up form',
        reply: (v) => {
          expect(v.url).toBe(social.url('/signup'));
          return [
            { name: 'save_account', args: { site: '127.0.0.1', username: BUSINESS.email, label: 'Murmur community', generate_password: true, login_url: social.url('/login') } },
            { name: 'type', args: { index: v.element(/input .*"Display name"/), text: DISPLAY_NAME, note: 'display name' } },
            { name: 'list_accounts', args: {} },
          ];
        },
      },
      {
        name: 'password from the vault',
        reply: (v) => {
          accountId = /\[(acc_[a-z0-9]+)\]/.exec(v.previousResult('save_account') ?? '')?.[1] ?? '';
          if (!accountId) throw new Error(`no account id in the save_account result: ${v.previousResult('save_account')}`);
          return [{ name: 'fill_credentials', args: { account_id: accountId, submit: false } }];
        },
      },
      {
        name: 'create the account',
        reply: (v) => {
          expect(v.elementLines().find((e) => e.line.includes('[password field]'))?.line).toContain('filled=true');
          return [{ name: 'click', args: { index: v.element(/button "Create account"/), note: 'create the account' } }];
        },
      },
      {
        name: 'log in: credentials',
        reply: (v) => {
          expect(v.url, v.text).toBe(social.url('/login?created=1'));
          expect(v.text).toContain('Your account was created');
          return [{ name: 'fill_credentials', args: { account_id: accountId, submit: false } }];
        },
      },
      { name: 'log in: submit', reply: (v) => [{ name: 'click', args: { index: v.element(/button "Log in"/), note: 'log in' } }] },
      {
        name: 'landing page and tracked link',
        reply: (v) => {
          expect(v.url).toBe(social.url('/home'));
          expect(v.text).toContain(`Welcome, ${DISPLAY_NAME}`);
          return [
            { name: 'save_landing_page', args: { title: 'Larkspur for dog walkers', slug: 'walkers', html: LANDING_HTML, publish: true } },
            { name: 'create_tracked_link', args: { target_url: `${h.baseUrl}/p/walkers`, channel: 'murmur', label: 'Murmur launch post' } },
          ];
        },
      },
      {
        name: 'write the post',
        reply: (v) => {
          const page = v.previousResult('save_landing_page') ?? '';
          expect(page).toContain('(published)');
          const link = /(https?:\/\/\S+\/r\/[a-z0-9]+)/.exec(v.previousResult('create_tracked_link') ?? '')?.[1];
          if (!link) throw new Error(`no short link in: ${v.previousResult('create_tracked_link')}`);
          trackedUrl = link;
          return [
            {
              name: 'type',
              args: {
                index: v.element(/textarea.*"New post"/),
                text: `Hi Murmur! We built Larkspur, booking and billing for independent dog walkers: clients book from a link and invoices go out every Friday. 14-day free trial: ${link}`,
              },
            },
            { name: 'click', args: { index: v.element(/button "Post"/), note: 'publish the post' } },
          ];
        },
      },
      {
        name: 'remember and finish',
        reply: (v) => {
          expect(v.text).toContain('We built Larkspur');
          return [
            {
              name: 'save_memory',
              args: {
                kind: 'skill',
                title: 'Posting on Murmur',
                content: 'Murmur: sign up at /signup (display name, email, password), log in at /login, then write in the "New post" box on /home and press Post. Links are allowed in posts.',
                tags: ['murmur', 'posting'],
              },
            },
            { name: 'finish', args: { status: 'done', summary: `Joined Murmur, published /p/walkers and posted the launch note with ${trackedUrl}.` } },
          ];
        },
      },
    ]);
    h.llm.json(
      'reflection',
      { memories: [{ kind: 'lesson', title: 'Murmur accepts link posts from new accounts', content: 'A brand-new Murmur account could post a link immediately after signing up; no waiting period or karma was needed.', importance: 3 }] },
      { match: (v) => v.system.includes('finished run') },
    );

    const live = await h.live();
    const done = await h.waitForApi<Task[], Task>(
      `/api/tasks?campaignId=${campaign.id}`,
      (tasks) => tasks.find((t) => t.title === TASK_TITLE && ['done', 'failed', 'blocked'].includes(t.status)),
      { timeout: 240_000, message: () => `the task to finish; pending script: ${h.llm.pending.join(', ')}` },
    );
    expect(done.status, done.result ?? '').toBe('done');

    // The post is on the third-party site, written by the account the agent created.
    const posts = (await (await fetch(social.url('/api/posts'))).json()) as MurmurPost[];
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ author: DISPLAY_NAME, email: BUSINESS.email });
    expect(posts[0]!.body).toContain(trackedUrl);
    landingUrl = `${h.baseUrl}/p/walkers`;

    // Run, steps, usage with costs.
    const runs = await h.api.get<Run[]>(`/api/runs?taskId=${done.id}`);
    expect(runs).toHaveLength(1);
    const detail = await h.api.get<RunDetail>(`/api/runs/${runs[0]!.id}`);
    expect(detail.run).toMatchObject({ status: 'completed', kind: 'task', provider: 'anthropic', model: 'claude-opus-5-5', steps: 10 });
    expect(detail.run.costUsd).toBeGreaterThan(0);
    expect(detail.steps.map((s) => s.actions.map((a) => `${a.tool}:${a.ok}`).join(','))).toEqual([
      'navigate:true',
      'click:true',
      'save_account:true,type:true,list_accounts:true',
      'fill_credentials:true',
      'click:true',
      'fill_credentials:true',
      'click:true',
      'save_landing_page:true,create_tracked_link:true',
      'type:true,click:true',
      'save_memory:true,finish:true',
    ]);
    expect(detail.steps.map((s) => s.url)).toContain(social.url('/home'));
    const usage = await h.deps.db.query<{ run_id: string | null; role: string; provider: string; model: string; cost: number }>(
      'SELECT run_id, role, provider, model, cost_usd::float8 AS cost FROM usage ORDER BY id',
    );
    const runUsage = usage.filter((u) => u.run_id === runs[0]!.id);
    expect(runUsage.filter((u) => u.role === 'agent')).toHaveLength(10);
    expect(runUsage.find((u) => u.role === 'fast')).toMatchObject({ provider: 'anthropic', model: 'claude-haiku-5-5' });
    expect(usage.every((u) => u.cost > 0)).toBe(true);
    expect(runUsage.filter((u) => u.role === 'agent').reduce((a, u) => a + u.cost, 0)).toBeCloseTo(detail.run.costUsd, 6);

    // Memories: the skill the agent saved and the reflection's lesson.
    const memories = await h.api.get<{ kind: string; title: string }[]>(`/api/memories?campaignId=${campaign.id}&limit=200`);
    expect(memories).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'skill', title: 'Posting on Murmur' })]));
    await h.waitFor(async () => (await h.api.get<{ title: string }[]>('/api/memories?q=Murmur&limit=50')).some((m) => m.title.includes('link posts')), {
      message: 'the reflection lesson',
    });

    // The live view showed the agent's browser.
    expect(live.frameCount).toBeGreaterThan(0);
    expect(live.frames.at(-1)!.subarray(0, 2).toString('hex')).toBe('ffd8');
    expect(live.statuses.some((s) => s.running && (s.url ?? '').startsWith(social.origin))).toBe(true);
    // ...with the agent's cursor (ephemeral action events at the clicked element) and its steps.
    const clicks = live.events.filter((e) => e.type === 'action' && e.data.tool === 'click');
    expect(clicks.length).toBeGreaterThanOrEqual(3);
    expect(clicks.every((e) => typeof e.data.x === 'number' && typeof e.data.y === 'number' && e.runId === runs[0]!.id)).toBe(true);
    expect(live.events.filter((e) => e.type === 'step' && e.runId === runs[0]!.id)).toHaveLength(10);

    // Events arrived in a sensible order.
    await sse.waitFor((e) => e.type === 'memory.saved' && e.title.includes('link posts'));
    const ev = sse.persisted;
    const onboardStart = indexOf(ev, (e) => e.type === 'run.started' && e.title.includes('Onboarding'), 'onboarding started');
    const onboardEnd = indexOf(ev, (e) => e.type === 'run.finished' && e.title.includes('Onboarding'), 'onboarding finished');
    const taskStarted = indexOf(ev, (e) => e.type === 'task.updated' && (e.data.task as Task).status === 'in_progress', 'task in progress');
    const runStart = indexOf(ev, (e) => e.type === 'run.started' && e.runId === runs[0]!.id, 'task run started');
    const firstStep = indexOf(ev, (e) => e.type === 'step' && e.runId === runs[0]!.id, 'first step');
    const pageSaved = indexOf(ev, (e) => e.type === 'page.saved', 'page saved');
    const memorySaved = indexOf(ev, (e) => e.type === 'memory.saved' && e.title.includes('Posting on Murmur'), 'memory saved');
    const runEnd = indexOf(ev, (e) => e.type === 'run.finished' && e.runId === runs[0]!.id, 'task run finished');
    const taskDone = indexOf(ev, (e) => e.type === 'task.updated' && (e.data.task as Task).status === 'done', 'task done');
    expect(onboardStart).toBeLessThan(onboardEnd);
    expect(onboardEnd).toBeLessThan(taskStarted);
    expect(taskStarted).toBeLessThan(runStart);
    expect(runStart).toBeLessThan(firstStep);
    expect(firstStep).toBeLessThan(pageSaved);
    expect(pageSaved).toBeLessThan(memorySaved);
    expect(memorySaved).toBeLessThan(runEnd);
    expect(runEnd).toBeLessThan(taskDone);
    expect(ev.filter((e) => e.type === 'step' && e.runId === runs[0]!.id)).toHaveLength(10);
    expect(sse.ofType('agent.status').length).toBeGreaterThan(0);
    expect(sse.ofType('browser').length).toBeGreaterThan(0);
    expect(ev.some((e) => e.type === 'message' && e.title.includes('Kickoff'))).toBe(true);

    // The generated password stayed in the vault: never in a model request, a step, an event or a log line.
    const [account] = await h.api.get<AccountEntry[]>('/api/accounts');
    expect(account).toMatchObject({ site: '127.0.0.1', username: BUSINESS.email, hasPassword: true });
    accountPassword = (await h.api.post<{ password: string }>(`/api/accounts/${account!.id}/reveal`)).password;
    expect(accountPassword.length).toBeGreaterThanOrEqual(16);
    expect(h.sites.social.site.state.users.get(BUSINESS.email)?.password).toBe(accountPassword);
    expect(h.llm.everything()).not.toContain(accountPassword);
    expect(JSON.stringify(detail.steps)).not.toContain(accountPassword);
    expect(JSON.stringify(sse.events)).not.toContain(accountPassword);
    expect(h.logs.join('\n')).not.toContain(accountPassword);
    expect(await h.dbText()).not.toContain(accountPassword);
    // Nor do cookies: the agent's Murmur session and the owner's dashboard session.
    const cookies = [...h.sites.social.site.state.sessions.keys(), h.api.cookie!.split('=')[1]!];
    expect(cookies.length).toBeGreaterThanOrEqual(2);
    for (const secret of cookies) {
      expect(h.llm.everything()).not.toContain(secret);
      expect(JSON.stringify(sse.events)).not.toContain(secret);
      expect(h.logs.join('\n')).not.toContain(secret);
    }
  });

  it('6. a buyer follows the tracked link, lands on the sandboxed page and leaves a lead', async () => {
    const [link] = await h.api.get<TrackedLink[]>(`/api/links?campaignId=${campaign.id}`);
    expect(link).toMatchObject({ channel: 'murmur', clicks: 0, url: trackedUrl });

    const ctx = await h.visitor();
    const page = await ctx.newPage();
    const landing = page.waitForResponse((r) => r.url().startsWith(landingUrl) && r.request().method() === 'GET');
    await page.goto(trackedUrl);
    const res = await landing;
    expect(res.status()).toBe(200);
    expect(res.headers()['content-security-policy']).toMatch(/^sandbox allow-forms allow-scripts/);
    expect(res.headers()['x-content-type-options']).toBe('nosniff');
    const landed = new URL(page.url());
    expect(landed.pathname).toBe('/p/walkers');
    expect(Object.fromEntries(landed.searchParams)).toMatchObject({ utm_source: 'murmur', utm_medium: 'rainmaker', ch: 'murmur', l: link!.code });
    expect(await page.evaluate(() => window.origin)).toBe('null');

    await page.fill('input[name="name"]', BUYER.name);
    await page.fill('input[name="email"]', BUYER.email);
    await page.fill('textarea[name="message"]', BUYER.message);
    await Promise.all([page.waitForURL(/\/p\/walkers\?thanks=1$/), page.click('button[type="submit"]')]);
    expect(await page.isVisible('#thanks')).toBe(true);
    expect(await page.isVisible('form')).toBe(false);
    await ctx.close();

    const leadEvent = await sse.waitFor((e) => e.type === 'lead.created');
    const leads = await h.api.get<Lead[]>(`/api/leads?campaignId=${campaign.id}`);
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ name: BUYER.name, email: BUYER.email, message: BUYER.message, source: 'murmur', status: 'new' });
    expect(leads[0]!.data).toMatchObject({ channel: 'murmur', link: link!.code, page: 'walkers' });
    expect((leadEvent.data.lead as Lead).id).toBe(leads[0]!.id);

    expect((await h.api.get<TrackedLink[]>(`/api/links?campaignId=${campaign.id}`))[0]!.clicks).toBe(1);
    expect((await h.api.get<LandingPage[]>(`/api/pages?campaignId=${campaign.id}`))[0]).toMatchObject({ slug: 'walkers', views: 1, submissions: 1 });
    const visits = await h.deps.db.query<{ kind: string; channel: string }>('SELECT kind, channel FROM visits WHERE campaign_id = $1 ORDER BY id', [campaign.id]);
    expect(visits).toEqual([
      { kind: 'click', channel: 'murmur' },
      { kind: 'view', channel: 'murmur' },
    ]);

    const metrics = await h.api.get<MetricsSummary>(`/api/metrics?campaignId=${campaign.id}&days=7`);
    expect(metrics.totals).toMatchObject({ views: 1, clicks: 1, leads: 1, conversions: 0, revenue: 0 });
    expect(metrics.totals.costUsd).toBeGreaterThan(0);
    expect(metrics.byChannel).toEqual(expect.arrayContaining([expect.objectContaining({ channel: 'murmur', clicks: 1, leads: 1 })]));
    expect(metrics.topLinks[0]).toMatchObject({ code: link!.code, clicks: 1 });
  });

  it('7. a sale arrives through the conversion webhook: revenue in the metrics, lead won', async () => {
    const wrongKey = await fetch(`${h.baseUrl}/hook/conversion/${campaign.id}?key=wrong`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: SALE_USD, email: BUYER.email }),
    });
    expect(wrongKey.status).toBe(403);

    const res = await fetch(`${h.baseUrl}/hook/conversion/${campaign.id}?key=${encodeURIComponent(campaign.webhookKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: SALE_USD, currency: 'usd', email: BUYER.email.toUpperCase(), note: 'Pack plan, annual' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const conversion = await sse.waitFor((e) => e.type === 'conversion');
    expect(conversion.data.conversion).toMatchObject({ amount: SALE_USD, currency: 'USD', source: 'webhook' });
    const [lead] = await h.api.get<Lead[]>(`/api/leads?campaignId=${campaign.id}`);
    expect(lead).toMatchObject({ email: BUYER.email, status: 'won', value: SALE_USD });
    const metrics = await h.api.get<MetricsSummary>(`/api/metrics?campaignId=${campaign.id}&days=7`);
    expect(metrics.totals).toMatchObject({ views: 1, clicks: 1, leads: 1, conversions: 1, revenue: SALE_USD });

    // The agent rests until its next scheduled work; nothing is in an error state.
    const state = await h.api.get<{ agent: { phase: string; lastError: string | null; nextWakeAt: string | null; openHelp: number }; browser: { running: boolean; lastError: string | null }; warnings: string[] }>('/api/state');
    expect(state.agent).toMatchObject({ phase: 'idle', lastError: null, openHelp: 0 });
    expect(Date.parse(state.agent.nextWakeAt ?? '')).toBeGreaterThan(Date.now());
    expect(state.browser).toMatchObject({ running: true, lastError: null });
    expect(state.warnings.join(' ')).not.toMatch(/provider|chromium|browser|APP_SECRET/i);
    // Nothing was asked of the model that the story did not script.
    expect(h.llm.scriptErrors).toEqual([]);
    expect(h.llm.unscripted.map(describeCall)).toEqual([]);
    expect(h.llm.pending).toEqual([]);
  });
});
