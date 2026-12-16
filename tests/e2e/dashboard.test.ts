import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccountEntry, AgentStatus, AppSettings, Campaign, ChatMessage, FileMeta, HelpRequest, Lead, Memory, MetricsSummary, ProviderStatus, Task, TrackedLink } from '../../shared/types';
import { BOARD, labSite, type LabSite } from './fixtures/lab';
import { startSite, type RunningSite } from './fixtures/server';
import { buildDashboard, canvasPicture, canvasPoint, DESKTOP, OwnerBrowser, PHONE, waitForText, type Screen } from './dashboard-browser';
import { CHROMIUM_AVAILABLE, startE2E, type E2E } from './harness';
import { gate, QUIET_SETTINGS } from './owner-loop';
import { RequestView, ScriptedProvider } from './scripted-provider';
import { describeCall, isRun } from './si-story';

/**
 * The owner's day one, in a real browser on the real dashboard served by the real server: first-run wizard, Home
 * while the agent onboards and works (and asks once for help), Live with real frames and taking control, Chat,
 * Results after a real buyer and a real sale, Work, Brain, every Settings section, signing out and expired sessions.
 * Phone-sized (390×844) for most of it, desktop (1280×800) for Live and Results. Only the model is scripted.
 */

const PASSWORD = 'dashboard owner password 1';
const NEW_PASSWORD = 'a brand new owner password 2';
const API_KEY = 'sk-ant-dashboard-e2e-0123456789SECRET';
const NEW_KEY = 'sk-ant-dashboard-replaced-9876543210SECRET';
const OPENAI_KEY = 'sk-openai-dashboard-e2e-SECRET';
const BUYER = { name: 'Dana Whitfield', email: 'dana@pawsandpaths.example', message: 'I walk 25 dogs a week. Do you handle recurring bookings?' };
const SALE_USD = 228;
const MANUAL_SALE_USD = 39;
const TASK = 'Try the Larkspur demo board';
const PARKED = 'Answer replies on Murmur (next week)';
const OWNER_TASK = 'Write three subject lines for the launch e-mail';
const TEACH_TOPIC = 'how to follow up with dog walkers who asked for a trial';
const QUESTION = 'May I mention the 14-day free trial on the demo board?';
const SKILL = 'Pressing the button on the demo board';
const LESSON = 'Owners answer yes/no questions fastest';
const FILE_FACT = 'Our best customers are walkers with 15 to 40 regular clients';

const BRIEF = {
  name: 'Larkspur',
  oneLiner: 'Booking and billing app for independent dog walkers',
  description: 'Clients book walks from a shared link; invoices go out automatically every Friday.',
  category: 'Business software for pet-care services',
  audience: ['Independent dog walkers with 15 to 40 regular clients'],
  painPoints: ['Chasing unpaid invoices'],
  benefits: ['Saves around four hours of admin a week'],
  features: ['Online booking', 'Automatic invoicing'],
  pricing: 'Solo $19/month; Pack $39/month',
  offer: '14-day free trial, no card required',
  proof: ['More than 1,800 walkers in the US and Canada'],
  objections: [],
  differentiators: ['Walk Report Cards that clients share'],
  tone: 'Friendly and practical',
  keywords: ['dog walking software'],
  constraints: [],
  unknowns: ['Is there an annual plan?'],
};

const LANDING_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Larkspur for dog walkers</title></head>
<body><main>
  <h1>Spend your day walking dogs, not chasing invoices</h1>
  <form data-lead-form>
    <label>Name <input name="name"></label>
    <label>Email <input name="email" type="email"></label>
    <label>Message <textarea name="message"></textarea></label>
    <button type="submit">Send me a trial invite</button>
  </form>
  <p data-thanks style="display:none" id="thanks">Thanks! We will email your trial invite today.</p>
</main></body></html>`;

const CHAT_QUESTION = 'What did you do today, in short?';
const CHAT_REPLY = [
  'Today I did **two things**:',
  '',
  '- tried the demo board (you helped once)',
  '- published [the walkers page](https://larkspur.example/walkers)',
  '',
  '<img src="x" onerror="window.__pwned=1"><script>window.__pwned=2</script>',
].join('\n');

describe.skipIf(!CHROMIUM_AVAILABLE)('the real dashboard on the real server: the owner’s day one', () => {
  let h: E2E;
  let web: ReturnType<typeof buildDashboard>;
  let lab: RunningSite<LabSite>;
  let owner: OwnerBrowser;
  let phone: Screen;
  let desktop: Screen | null = null;
  let campaign: Campaign;
  const openai = new ScriptedProvider({ provider: 'openai' });
  const onboardingSeen = gate();
  const workingSeen = gate();
  const liveDone = gate();
  let taskTitleSeenAtStep3 = '';

  beforeAll(async () => {
    web = buildDashboard();
    lab = await startSite(labSite());
    h = await startE2E({ config: { webDir: web.dir }, settings: QUIET_SETTINGS, extraProviders: [openai] });
    owner = await OwnerBrowser.launch(h);
    scriptTheStory();
  }, 240_000);

  afterAll(async () => {
    // A failed step may leave a scripted answer waiting: release them so the runtime can stop.
    for (const g of [onboardingSeen, workingSeen, liveDone]) g.open();
    await desktop?.close().catch(() => undefined);
    await phone?.close().catch(() => undefined);
    await owner?.close();
    await h?.stop();
    await lab?.close();
    web?.cleanup();
  }, 120_000);

  /** The model's side of the story, scripted up front (each answer is used once, in order). */
  function scriptTheStory(): void {
    h.llm.json('product brief', (v: RequestView) => {
      expect(v.text).toContain(FILE_FACT); // the file uploaded in the wizard reached the brief
      return BRIEF;
    }, { match: (v) => v.system.includes('product brief') });
    h.llm.steps(isRun('onboard'), [
      {
        name: 'onboard: strategy and tasks (after the owner saw it onboarding)',
        reply: async () => {
          await onboardingSeen.promise;
          return [
            { name: 'update_strategy', args: { strategy: '## Strategy\n- Segment: solo dog walkers.\n- Channel: the demo board, then Murmur.' } },
            { name: 'add_task', args: { title: TASK, description: `Open ${lab.url('/board')}, check the board with the owner and press its button.`, kind: 'research', priority: 90 } },
            { name: 'add_task', args: { title: PARKED, description: 'Check replies to the launch post.', kind: 'engage', priority: 40, delay_hours: 72 } },
            { name: 'message_owner', args: { content: 'Kickoff: I start with the **demo board**, then Murmur.' } },
          ];
        },
      },
      { name: 'onboard: finish', reply: [{ name: 'finish', args: { status: 'done', summary: 'Strategy written and 2 tasks created.' } }] },
    ]);
    h.llm.steps(isRun('task', TASK), [
      { name: 'task: open the board', reply: [{ name: 'navigate', args: { url: lab.url('/board'), note: 'Open the demo board' } }] },
      {
        name: 'task: ask the owner (after the owner saw it working)',
        reply: async () => {
          await workingSeen.promise;
          return [{ name: 'ask_owner', args: { kind: 'question', title: QUESTION, detail: 'The board has a free-text field; I would like to mention the trial there.', options: ['Yes, go ahead', 'No'], wait_here: true } }];
        },
      },
      {
        name: 'task: press the button (after the owner handed the browser back)',
        reply: async (v) => {
          expect(v.previousResult('ask_owner')).toContain('The owner answered: "Yes, go ahead"');
          taskTitleSeenAtStep3 = v.runTitle ?? '';
          await liveDone.promise;
          return [{ name: 'click', args: { index: v.element(/button "Hit me"/), note: 'Press the Hit me button' } }];
        },
      },
      {
        name: 'task: page, link, account, memory',
        reply: (v) => {
          // One click by the owner in Live, one by the agent.
          expect(v.text).toContain('Clicks: 2');
          return [
            { name: 'save_landing_page', args: { title: 'Larkspur for dog walkers', slug: 'walkers', html: LANDING_HTML, publish: true } },
            { name: 'create_tracked_link', args: { target_url: `${h.baseUrl}/p/walkers`, channel: 'murmur', label: 'Murmur launch post' } },
            { name: 'save_account', args: { site: '127.0.0.1', username: 'hello@larkspur.example', label: 'Demo board', generate_password: true, login_url: lab.url('/signin') } },
            { name: 'save_memory', args: { kind: 'skill', title: SKILL, content: 'The demo board counts clicks on "Hit me"; type notes into the Note field first.', tags: ['demo'] } },
          ];
        },
      },
      { name: 'task: finish', reply: [{ name: 'finish', args: { status: 'done', summary: 'Pressed the board button with the owner; published /p/walkers with a tracked link.' } }] },
    ]);
    h.llm.json('task reflection', { memories: [{ kind: 'lesson', title: LESSON, content: 'A question with two quick replies was answered within a minute from the phone.', importance: 3 }] }, {
      match: (v) => v.system.includes('finished run') && v.text.includes(TASK),
    });
  }

  /** Server state, for "the dashboard shows what is really there" assertions. */
  const api = {
    settings: () => h.api.get<AppSettings>('/api/settings'),
    tasks: () => h.api.get<Task[]>('/api/tasks?limit=500'),
    agent: async () => (await h.api.get<{ agent: AgentStatus }>('/api/state')).agent,
  };

  async function waitTask(title: string, statuses: Task['status'][], timeout = 180_000): Promise<Task> {
    return h.waitForApi<Task[], Task>('/api/tasks?limit=500', (ts) => ts.find((t) => t.title.includes(title) && statuses.includes(t.status)), {
      timeout,
      message: () => `task "${title}" to become ${statuses.join('/')}; pending script: ${h.llm.pending.join(', ')}`,
    });
  }

  async function waitResting(): Promise<void> {
    await h.waitFor(
      async () => {
        const a = await api.agent();
        return (a.phase === 'idle' || a.phase === 'waiting_human') && !a.currentRun;
      },
      { timeout: 90_000, message: () => `the agent to rest; pending script: ${h.llm.pending.join(', ')}` },
    );
  }

  /** Follows a link of the app's own navigation (tab bar on a phone, sidebar on a desktop, or the More page). */
  async function nav(s: Screen, name: string): Promise<void> {
    await s.front();
    const main = s.page.getByRole('navigation', { name: 'Main' });
    const link = main.getByRole('link', { name: new RegExp(`^${name}`) });
    if (await link.count()) {
      await link.first().click();
    } else {
      await main.getByRole('link', { name: /^More/ }).click();
      await s.page.getByRole('main').getByRole('link', { name: new RegExp(`^${name}`) }).first().click();
    }
    await s.page.getByRole('heading', { level: 1, name: new RegExp(`^${name}`) }).waitFor();
  }

  it('1. first run: password with the setup code from the log, an AI key, the product with a file, the business, Start', async () => {
    phone = await owner.open(PHONE);
    const { page } = phone;
    await phone.goto('/');
    await page.getByRole('heading', { name: 'Create your password' }).waitFor();
    await phone.check('01-wizard-password');

    // A wrong code is refused with a clear message, and nothing is signed in.
    phone.allow(401, '/api/auth/setup');
    await page.getByLabel('One-time setup code').fill('AAAAA-AAAAA');
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByLabel('Repeat the password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Create password' }).click();
    await page.getByText('That setup code is not right. Copy it again from the server log.').waitFor();
    await phone.check('01b-wizard-wrong-code');
    phone.strict();

    await page.getByLabel('One-time setup code').fill(h.setupCode());
    await page.getByRole('button', { name: 'Create password' }).click();

    // The AI key: a key the provider refuses, then a good one.
    await page.getByRole('heading', { name: 'Connect an AI provider' }).waitFor();
    expect(await page.getByRole('button', { name: 'Continue' }).isDisabled()).toBe(true);
    // The key field's reveal button says what it reveals (it used to read "Show password").
    expect(await page.getByRole('button', { name: 'Show API key' }).count()).toBe(3);
    expect(await page.getByRole('button', { name: 'Show password' }).count()).toBe(0);
    phone.allow(400, '/api/providers/anthropic/key');
    const keyInput = page.getByRole('textbox', { name: 'API key', exact: true }).first();
    await keyInput.fill('not-a-real-key');
    await page.getByRole('button', { name: 'Save key' }).first().click();
    const keyError = page.getByRole('alert').first();
    await keyError.waitFor();
    expect(await keyError.innerText()).toMatch(/key/i);
    phone.strict();
    await keyInput.fill(API_KEY);
    await page.getByRole('button', { name: 'Save key' }).first().click();
    await page.getByText(`Connected ····${API_KEY.slice(-4)}`).waitFor();
    expect(await phone.text()).not.toContain(API_KEY);
    await phone.check('02-wizard-key');
    await page.getByRole('button', { name: 'Continue' }).click();

    // The product: the fixture business website and an uploaded file.
    await page.getByRole('heading', { name: 'What are you selling?' }).waitFor();
    await page.getByLabel('Website').fill(h.sites.business.url('/'));
    await page.locator('input[type="file"]').first().setInputFiles({
      name: 'sales-notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(`Larkspur sales notes\n\n${FILE_FACT}. They usually invoice by hand.\n`),
    });
    await page.getByRole('list', { name: 'Selected files' }).getByText('sales-notes.txt').waitFor();
    await page.getByLabel('Product name').fill('Larkspur');
    await page.getByLabel('What counts as a sale?').fill('A dog walker starts a free trial');
    await page.getByLabel('Where should buyers end up?').fill(h.sites.business.url('/pricing'));
    await phone.check('03-wizard-product');
    await page.getByRole('button', { name: 'Continue' }).click();

    // Who it works for, how independent it is, today's budget.
    await page.getByRole('heading', { name: 'Who does it work for?' }).waitFor();
    await page.getByLabel('Business name').fill('Larkspur Software LLC');
    await page.getByLabel('Contact e-mail it may use').fill('hello@larkspur.example');
    await page.getByLabel('Your name').fill('Robin Ash');
    await page.getByRole('radio', { name: /^Balanced/ }).check();
    await page.getByLabel('Daily AI budget (USD)').fill('12');
    await phone.check('04-wizard-business');
    await page.getByRole('button', { name: 'Start selling' }).click();
    await page.getByRole('heading', { level: 1, name: 'Home' }).waitFor({ timeout: 60_000 });

    // The server has what the owner entered (read through the API client, signed in on its own).
    await h.login(PASSWORD);
    const settings = await api.settings();
    expect(settings).toMatchObject({ autonomy: 'balanced', dailyBudgetUsd: 12, business: { businessName: 'Larkspur Software LLC', email: 'hello@larkspur.example', ownerName: 'Robin Ash' } });
    [campaign] = await h.api.get<Campaign[]>('/api/campaigns');
    expect(campaign).toMatchObject({ name: 'Larkspur', status: 'active', sourceUrl: h.sites.business.url('/'), goal: 'A dog walker starts a free trial', ctaUrl: h.sites.business.url('/pricing') });
    const files = await h.api.get<FileMeta[]>(`/api/campaigns/${campaign.id}/files`);
    expect(files.map((f) => [f.name, f.kind])).toEqual([['sales-notes.txt', 'upload']]);
    expect((await h.api.get<ProviderStatus[]>('/api/providers')).find((p) => p.id === 'anthropic')).toMatchObject({ configured: true, source: 'app' });
    expect(h.llm.validations).toEqual({ accepted: 1, rejected: 1 });
    expect((await api.agent()).enabled).toBe(true);
  }, 240_000);

  it('2. Home: onboarding, then working; the feed moves; a "Needs you" card is answered from the card', async () => {
    const { page } = phone;
    const hero = page.locator('section[aria-labelledby="hero-phase"]');

    // Onboarding: the agent reads the product and plans (held until the owner has seen it).
    await waitForText(hero, /Working/, 90_000);
    await waitForText(hero, /onboard|getting to know|Larkspur/i);
    // "Worth fixing" lists the server's configuration warnings once each (it used to repeat the storage one).
    const serverWarnings = (await h.api.get<{ warnings: string[] }>('/api/state')).warnings;
    const health = page.getByRole('region', { name: 'Worth fixing' });
    if (serverWarnings.length) expect(await health.getByRole('listitem').allInnerTexts()).toEqual(serverWarnings);
    else expect(await health.count()).toBe(0);
    await phone.check('05-home-onboarding');
    onboardingSeen.open();

    // Working on the task the onboarding created; the activity feed shows the run and its steps.
    const feed = page.getByRole('region', { name: 'Activity' });
    await waitForText(feed, /Kickoff/, 90_000);
    await waitForText(hero, new RegExp(TASK), 90_000);
    await waitForText(feed, /Open the demo board/, 60_000);
    // Messages read as text in the feed (no "**" of raw markdown), and a step without a note is not listed twice.
    expect(await feed.innerText()).not.toContain('**');
    expect(await feed.innerText()).not.toMatch(/^finish\nfinish$/m);
    expect(await hero.innerText()).toMatch(/Working\s*·\s*step 2/);
    await phone.check('06-home-working');
    workingSeen.open();

    // The agent asks once; the card appears and is answered with a quick reply.
    const needs = page.getByRole('region', { name: /^Needs you/ });
    const card = needs.getByRole('article', { name: QUESTION });
    await card.waitFor({ timeout: 60_000 });
    await waitForText(hero, /Waiting for you|Working/);
    // The running run carries its real totals so far (the Work and run screens show them), not "$0.00 · 0 tokens".
    const running = await h.waitFor(async () => {
      const r = (await api.agent()).currentRun;
      return r && r.costUsd > 0 ? r : null;
    }, { timeout: 30_000, message: 'the current run’s totals in the agent status' });
    expect(running).toMatchObject({ title: TASK, provider: 'anthropic', model: 'claude-opus-5-5' });
    expect(running.inputTokens).toBeGreaterThan(0);
    await phone.check('07-home-needs-you');
    await card.getByRole('button', { name: 'Yes, go ahead' }).click();
    await card.waitFor({ state: 'detached' });
    const [help] = await h.api.get<HelpRequest[]>('/api/help?status=all');
    expect(help).toMatchObject({ title: QUESTION, status: 'resolved', response: 'Yes, go ahead' });
    // The agent continues: its next request carries the answer (asserted in the script) and waits for Live.
    await h.waitFor(() => taskTitleSeenAtStep3 !== '', { timeout: 60_000, message: 'the step after the answer' });
    await phone.verify('home after the answer');
  }, 300_000);

  it('3. Live (desktop): real frames; take control, click and type through the canvas, hand back; the agent continues', async () => {
    desktop = await owner.open(DESKTOP, { storageState: await phone.context.storageState() });
    const { page } = desktop;
    await desktop.goto('/live');
    await page.getByRole('heading', { level: 1, name: 'Live browser' }).waitFor();
    // The canvas is painted with the agent's real page, not blank.
    const first = await h.waitFor(async () => {
      const p = await canvasPicture(page);
      return p.width >= 300 && p.colours > 4 ? p : null;
    }, { timeout: 60_000, message: 'a painted live canvas' });
    expect(first.width).toBe(1280);
    await waitForText(page.getByRole('textbox', { name: 'Address' }), /./).catch(() => undefined);
    expect(await page.getByRole('textbox', { name: 'Address' }).inputValue()).toContain(new URL(lab.url('/board')).host);
    await desktop.check('08-live-watching');

    // Watching only: a click on the canvas does nothing on the page.
    const field = await canvasPoint(page, BOARD.field.x, BOARD.field.y);
    await page.mouse.click(field.x, field.y);
    await page.waitForTimeout(500);
    expect(lab.site.state.reports.filter((r) => r.type === 'click' || r.type === 'input')).toEqual([]);

    // Take control: click the field, type with the keyboard, press the button through the canvas.
    await page.getByRole('button', { name: 'Take control', exact: true }).click();
    await page.getByText(/you.re driving/i).first().waitFor();
    await h.waitFor(async () => (await h.api.get<{ control: string }>('/api/browser')).control === 'human', { message: 'control to pass to the owner' });
    // The "you're driving" bar moved the picture: aim again.
    const target = await canvasPoint(page, BOARD.field.x, BOARD.field.y);
    await page.mouse.click(target.x, target.y);
    await page.keyboard.type('hello from Robin', { delay: 20 });
    await h.waitFor(() => lab.site.state.reports.some((r) => r.type === 'input' && r.value === 'hello from Robin'), { message: () => `the typed text on the board; reports: ${JSON.stringify(lab.site.state.reports.slice(-5))}` });
    const button = await canvasPoint(page, BOARD.button.x, BOARD.button.y);
    await page.mouse.click(button.x, button.y);
    await h.waitFor(() => lab.site.state.reports.some((r) => r.type === 'click' && r.value === 'hit'), { message: 'the click on the board' });
    // The picture follows: the canvas changed after the owner typed and clicked.
    await h.waitFor(async () => (await canvasPicture(page)).hash !== first.hash, { timeout: 30_000, message: 'a new frame after the owner’s input' });
    await desktop.check('09-live-driving');

    // On the phone (still the owner's turn): tap the field through the canvas, type with the soft keyboard and a
    // special key.
    const p = phone.page;
    await phone.goto('/live');
    await h.waitFor(async () => (await canvasPicture(p)).colours > 4, { timeout: 60_000, message: 'a painted live canvas on the phone' });
    await p.getByText(/you.re driving/i).first().waitFor();
    const tap = await canvasPoint(p, BOARD.field.x + 120, BOARD.field.y);
    await p.touchscreen.tap(tap.x, tap.y);
    await p.getByRole('button', { name: 'Show keyboard' }).tap();
    await p.keyboard.type(' ok!');
    await p.getByRole('toolbar', { name: 'Special keys' }).getByRole('button', { name: 'Backspace' }).tap();
    await h.waitFor(() => lab.site.state.reports.some((r) => r.type === 'input' && r.value === 'hello from Robin ok'), {
      message: () => `the phone's typing on the board; last reports: ${JSON.stringify(lab.site.state.reports.slice(-4))}`,
    });
    await phone.check('09b-live-phone-driving');
    await p.getByRole('button', { name: 'Hide keyboard' }).tap();

    // Hand back on the desktop; the agent continues on the page (its click makes it "Clicks: 2", asserted in the script).
    await desktop.front();
    await page.getByRole('button', { name: 'Hand back to the agent' }).click();
    await page.getByText(/you.re driving/i).first().waitFor({ state: 'detached' });
    await h.waitFor(async () => (await h.api.get<{ control: string }>('/api/browser')).control === 'agent', { message: 'control back to the agent' });
    liveDone.open();
    await waitForText(page.getByRole('main'), /Press the Hit me button|Hit me/, 60_000);
    const done = await waitTask(TASK, ['done', 'failed', 'blocked']);
    expect(done.status, done.result ?? '').toBe('done');
    await h.waitFor(() => lab.site.state.reports.filter((r) => r.type === 'click').length === 2, { message: 'the agent’s click' });
    await desktop.check('10-live-after');
  }, 300_000);

  it('4. Chat: a message gets the scripted reply, rendered as sanitised Markdown', async () => {
    await waitResting();
    h.llm.step('chat: answer', (v) => {
      expect(v.stable[0]).toContain(CHAT_QUESTION);
      return { text: CHAT_REPLY };
    }, { match: isRun('chat') });
    const { page } = phone;
    await nav(phone, 'Chat');
    const log = page.getByRole('log', { name: 'Conversation' });
    await log.getByText('Kickoff').waitFor();
    await page.getByLabel('Message to the agent').fill(CHAT_QUESTION);
    await page.getByRole('button', { name: 'Send' }).click();
    await log.getByText(CHAT_QUESTION).waitFor();
    await log.locator('strong', { hasText: 'two things' }).waitFor({ timeout: 90_000 });
    const link = log.getByRole('link', { name: 'the walkers page' });
    expect(await link.getAttribute('href')).toBe('https://larkspur.example/walkers');
    expect(await link.getAttribute('target')).toBe('_blank');
    expect(await log.locator('img, script').count()).toBe(0);
    // Raw HTML in the agent's message is shown as text, not parsed (no CSP violation in the console either).
    await log.getByText('<img src="x" onerror=', { exact: false }).waitFor();
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    const messages = await h.api.get<ChatMessage[]>(`/api/messages?campaignId=${campaign.id}`);
    expect(messages.slice(-2).map((m) => m.role)).toEqual(['owner', 'agent']);
    await phone.check('11-chat');
  }, 180_000);

  it('5. Results: a buyer clicks, leaves a lead and buys; tiles, chart, leads, pages, links, CSV and a manual sale', async () => {
    const [link] = await h.api.get<TrackedLink[]>(`/api/links?campaignId=${campaign.id}`);
    expect(link).toBeDefined();
    // A buyer follows the tracked link and fills in the landing page's form.
    const ctx = await h.visitor();
    const buyer = await ctx.newPage();
    await buyer.goto(link!.url);
    await buyer.waitForURL(/\/p\/walkers/);
    await buyer.fill('input[name="name"]', BUYER.name);
    await buyer.fill('input[name="email"]', BUYER.email);
    await buyer.fill('textarea[name="message"]', BUYER.message);
    await Promise.all([buyer.waitForURL(/thanks=1/), buyer.click('button[type="submit"]')]);
    await ctx.close();
    const [lead] = await h.waitForApi<Lead[], Lead[]>(`/api/leads?campaignId=${campaign.id}`, (ls) => (ls.length ? ls : null));

    const { page } = phone;
    await nav(phone, 'Results');
    const totals = page.getByRole('region', { name: /^Totals for the last 7 days/ });
    await waitForText(totals, /Leads\s*1/);
    // Each tile is a radio named "<metric> [In the chart] <value> <change> <ratio>".
    const tile = (metric: string, value: string) => totals.getByRole('radio', { name: new RegExp(`^${metric}( In the chart)? ${value.replace(/[$.]/g, '\\$&')} `) });
    expect(await tile('Visits', '1').count()).toBe(1);
    expect(await tile('Link clicks', '1').count()).toBe(1);
    expect(await tile('Leads', '1').count()).toBe(1);

    // Leads: open it, change the status, add a note.
    await page.getByRole('navigation', { name: 'Results sections' }).getByRole('link', { name: /^Leads/ }).click();
    const leads = page.getByRole('list', { name: 'Leads' });
    await leads.getByRole('button', { name: new RegExp(BUYER.name) }).click();
    const detail = page.getByRole('article').filter({ hasText: BUYER.email }).first();
    await detail.getByText(BUYER.message).waitFor();
    await detail.getByRole('radiogroup', { name: 'Lead status' }).getByRole('radio', { name: 'Contacted' }).click();
    await h.waitFor(async () => (await h.api.get<Lead[]>(`/api/leads?campaignId=${campaign.id}`))[0]?.status === 'contacted', { message: 'the lead status' });
    await detail.getByLabel('Notes').fill('Called on Tuesday; wants the Pack plan.');
    await detail.getByRole('button', { name: 'Save notes and value' }).click();
    await h.waitFor(async () => (await h.api.get<Lead[]>(`/api/leads?campaignId=${campaign.id}`))[0]?.notes === 'Called on Tuesday; wants the Pack plan.', { message: 'the lead note' });
    await phone.check('12-results-lead');
    await page.keyboard.press('Escape');

    // The sale arrives through the webhook: the lead is won and the tiles show it.
    const res = await fetch(`${h.baseUrl}/hook/conversion/${campaign.id}?key=${encodeURIComponent(campaign.webhookKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: SALE_USD, currency: 'usd', email: BUYER.email }),
    });
    expect(res.status).toBe(200);
    await h.waitFor(async () => (await h.api.get<Lead[]>(`/api/leads?campaignId=${campaign.id}`))[0]?.status === 'won', { message: 'the lead to be won' });

    // CSV export downloads the lead.
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'Export CSV' }).click()]);
    const csv = readFileSync((await download.path())!, 'utf8');
    expect(csv).toContain(BUYER.email);
    expect(csv).toContain(BUYER.name);

    // Pages: the landing page with its real numbers, and its preview.
    await page.getByRole('navigation', { name: 'Results sections' }).getByRole('link', { name: 'Pages' }).click();
    const pageCard = page.getByRole('main').locator('article, li, section').filter({ has: page.getByRole('heading', { name: 'Larkspur for dog walkers' }) }).first();
    await pageCard.waitFor();
    expect(await pageCard.innerText()).toMatch(/Visits\s*1[\s\S]*Sign-ups\s*1/);
    await pageCard.getByRole('button', { name: 'Preview' }).click();
    const preview = page.frameLocator('iframe').first();
    await preview.getByRole('heading', { name: /walking dogs/ }).waitFor();
    await phone.check('13-results-pages');
    await page.keyboard.press('Escape');

    // Links: the tracked link with its click.
    await page.getByRole('navigation', { name: 'Results sections' }).getByRole('link', { name: 'Links' }).click();
    const links = page.getByRole('list', { name: 'Tracked links' });
    await waitForText(links, /Murmur launch post[\s\S]*\b1\s*click\b/);
    await phone.check('14-results-links');

    // Record a sale by hand.
    await page.getByRole('navigation', { name: 'Results sections' }).getByRole('link', { name: 'Overview' }).click();
    await page.getByRole('button', { name: 'Record a sale' }).first().click();
    const sheet = page.getByRole('dialog');
    await sheet.getByLabel('Amount').fill(String(MANUAL_SALE_USD));
    await sheet.getByLabel('Note').fill('Paid by bank transfer');
    await sheet.getByRole('button', { name: /Record/ }).last().click();
    await sheet.waitFor({ state: 'detached' });
    const metrics = await h.waitForApi<MetricsSummary, MetricsSummary>(`/api/metrics?campaignId=${campaign.id}&days=7`, (m) => (m.totals.conversions === 2 ? m : null));
    expect(metrics.totals).toMatchObject({ views: 1, clicks: 1, leads: 1, conversions: 2, revenue: SALE_USD + MANUAL_SALE_USD });
    await waitForText(totals, /Sales\s*2/);
    expect(await tile('Sales', '2').count()).toBe(1);
    expect(await tile('Revenue', `$${SALE_USD + MANUAL_SALE_USD}.00`).count()).toBe(1);
    // The chart and its table are drawn from the real days.
    expect(await page.getByRole('table', { name: 'Visits by day' }).count()).toBe(1);
    // A count axis has whole-number ticks, each label once (one visit used to read "1, 1, 1, 0").
    const ticks = await page.getByRole('region', { name: 'Visits per day' }).locator('svg text[text-anchor="end"]').evaluateAll((els) => els.map((e) => e.textContent ?? ''));
    expect(ticks.length).toBeGreaterThanOrEqual(2);
    expect(new Set(ticks).size).toBe(ticks.length);
    await phone.check('15-results-overview');

    // The same on a desktop.
    await desktop!.goto('/results');
    const dtotals = desktop!.page.getByRole('region', { name: /^Totals for the last 7 days/ });
    await waitForText(dtotals, /Sales\s*2/);
    // Every axis label is inside the chart (the last day's label used to be cut off at the right edge).
    const clipped = await desktop!.page.getByRole('region', { name: 'Visits per day' }).locator('svg').first().evaluate((svg) => {
      const width = svg.getBoundingClientRect().width;
      return [...svg.querySelectorAll('text')].map((t) => ({ text: t.textContent, right: t.getBBox().x + t.getBBox().width })).filter((t) => t.right > width + 0.5);
    });
    expect(clipped).toEqual([]);
    await desktop!.check('16-results-desktop');
    expect(lead!.email).toBe(BUYER.email);
  }, 240_000);

  it('6. Work: the board and the run history show what happened; a new task is picked up', async () => {
    const { page } = phone;
    await nav(phone, 'Work');
    const main = page.getByRole('main');
    await waitForText(main, new RegExp(TASK));
    await waitForText(main, new RegExp(PARKED.replace(/[()]/g, '.')));
    await phone.check('17-work-tasks');

    // Run history and the real step log.
    await page.getByRole('navigation', { name: 'Work sections' }).getByRole('link', { name: 'Runs' }).click();
    const runs = page.getByRole('list', { name: 'Runs' });
    await waitForText(runs, /Onboarding/);
    await runs.getByRole('link', { name: new RegExp(TASK) }).first().click();
    await waitForText(page.getByRole('main'), /Open the demo board[\s\S]*Press the Hit me button/);
    const text = await page.getByRole('main').innerText();
    expect(text).toContain('The owner answered: "Yes, go ahead"');
    // The agent's click changed the counter ("Clicks: 1" → "Clicks: 2"): the log must not say nothing changed.
    expect(text).toMatch(/Clicked \[\d+\] button "Hit me"\./);
    expect(text).not.toContain('nothing seemed to change');
    await phone.check('18-work-run-detail');
    await page.getByRole('link', { name: 'All runs' }).click();

    // A task the owner adds is picked up and done.
    h.llm.step('owner task: finish', [{ name: 'finish', args: { status: 'done', summary: 'Three subject lines are in the chat.' } }], { match: isRun('task', OWNER_TASK) });
    await page.getByRole('navigation', { name: 'Work sections' }).getByRole('link', { name: 'Tasks' }).click();
    await page.getByRole('button', { name: 'Add a task' }).click();
    const form = page.getByRole('dialog');
    await form.getByLabel('Title').fill(OWNER_TASK);
    await form.getByLabel('Instructions').fill('Short, friendly, no discounts.');
    await form.getByRole('button', { name: /Add/ }).last().click();
    await form.waitFor({ state: 'detached' });
    await waitForText(main, new RegExp(OWNER_TASK));
    await waitTask(OWNER_TASK, ['done']);
    await waitForText(page.getByRole('region', { name: /^Done/ }), new RegExp(OWNER_TASK), 60_000);
    await phone.check('19-work-owner-task');
  }, 240_000);

  it('7. Brain: the seeded playbook and what the agent saved, searchable; "Teach it" queues a learning task', async () => {
    await waitResting();
    const { page } = phone;
    await nav(phone, 'Brain');
    const library = page.getByRole('region', { name: 'What it knows' });
    const list = library.getByRole('list', { name: 'Memories' });
    await waitForText(list, new RegExp(SKILL));
    await waitForText(list, new RegExp(LESSON));
    await library.getByRole('group', { name: 'Filter by kind' }).getByRole('button', { name: /^Playbook/ }).click();
    const playbook = await list.getByRole('listitem').count();
    expect(playbook).toBeGreaterThan(0);
    const seeded = await h.api.get<Memory[]>('/api/memories?kind=playbook&limit=500');
    expect(seeded.length).toBeGreaterThan(0);
    await waitForText(list, new RegExp(seeded[0]!.title.slice(0, 30).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await library.getByRole('group', { name: 'Filter by kind' }).getByRole('button', { name: /^All/ }).click();
    await library.getByRole('searchbox', { name: 'Search memories' }).fill('demo board');
    await waitForText(list, new RegExp(SKILL));
    await h.waitFor(async () => !(await list.textContent())!.includes(LESSON), { message: 'the search to filter' });
    // The best match comes first.
    expect(await list.getByRole('listitem').first().textContent()).toContain(SKILL);
    await phone.check('20-brain');

    // Teach it: a topic becomes a learning task, visible in Work.
    const studyTitle = `Study: ${TEACH_TOPIC}`;
    h.llm.steps((v) => (v.runTitle ?? '').startsWith('Study:'), [
      { name: 'learning: save', reply: [{ name: 'save_memory', args: { kind: 'playbook', title: 'Follow up within a day', content: 'Walkers who asked for a trial convert best when followed up within 24 hours with one concrete next step.' } }] },
      { name: 'learning: finish', reply: [{ name: 'finish', args: { status: 'done', summary: 'Saved one playbook entry.' } }] },
    ]);
    const teach = page.getByRole('region', { name: 'Teach it' });
    await teach.getByLabel('Topic or question').fill(TEACH_TOPIC);
    await teach.getByRole('button', { name: 'Start studying' }).click();
    await waitForText(teach, /Queued|Studying now|Learned/);
    const learning = await waitTask('Study:', ['todo', 'in_progress', 'done']);
    expect(learning.title).toBe(studyTitle.slice(0, 160));
    await nav(phone, 'Work');
    await waitForText(page.getByRole('main'), /Study:/);
    await waitTask('Study:', ['done']);
    await phone.check('21-work-learning');
  }, 240_000);

  it('8. Settings: every section loads real data and saves', async () => {
    await waitResting();
    const { page } = phone;
    await nav(phone, 'Settings');
    await phone.check('22-settings');
    const sections = page.getByRole('navigation', { name: 'Settings sections' });
    const open = async (name: string) => {
      await sections.getByRole('link', { name: new RegExp(`^${name}`) }).click();
      await page.getByRole('heading', { level: 1, name }).waitFor();
    };
    const back = async () => {
      await page.getByRole('link', { name: 'All settings' }).click();
      await sections.waitFor();
    };

    // Autonomy and budget: saved and applied by the server.
    await open('Autonomy and limits');
    // Each card saves on its own (its Save row appears once something changed).
    const independence = page.getByRole('region', { name: 'How independent it is' });
    await independence.getByRole('radio', { name: /^Supervised/ }).check();
    await independence.getByRole('button', { name: 'Save changes' }).click();
    const pace = page.getByRole('region', { name: 'Budget and pace' });
    await pace.getByLabel('Daily AI budget (USD)').fill('25');
    await pace.getByRole('button', { name: 'Save changes' }).click();
    await h.waitFor(async () => {
      const s = await api.settings();
      return s.autonomy === 'supervised' && s.dailyBudgetUsd === 25;
    }, { message: 'the autonomy and budget to be saved' });
    await h.waitFor(async () => (await api.agent()).dailyBudgetUsd === 25, { message: 'the agent to apply the budget' });
    await phone.check('23-settings-autonomy');
    await back();

    // AI and spend: replace the key, add and remove a second provider's key.
    await open('AI and spend');
    const spend = page.getByRole('region', { name: 'Spend' });
    await waitForText(spend, /\$\d/);
    const keys = page.getByRole('region', { name: 'Provider keys' });
    const anthropicCard = keys.locator('div.rounded-card').filter({ hasText: 'Anthropic (Claude)' }).first();
    await anthropicCard.getByRole('button', { name: 'Replace key' }).click();
    await anthropicCard.getByRole('textbox', { name: 'API key', exact: true }).fill(NEW_KEY);
    await anthropicCard.getByRole('button', { name: 'Save key' }).click();
    await anthropicCard.getByText(`Connected ····${NEW_KEY.slice(-4)}`).waitFor();
    const openaiCard = keys.locator('div.rounded-card').filter({ hasText: 'OpenAI (GPT)' }).first();
    await openaiCard.getByRole('textbox', { name: 'API key', exact: true }).fill(OPENAI_KEY);
    await openaiCard.getByRole('button', { name: 'Save key' }).click();
    await openaiCard.getByText(`Connected ····${OPENAI_KEY.slice(-4)}`).waitFor();
    await openaiCard.getByRole('button', { name: 'Remove' }).click();
    await openaiCard.getByRole('button', { name: 'Remove key' }).click();
    await openaiCard.getByText('Not connected').waitFor();
    const providers = await h.api.get<ProviderStatus[]>('/api/providers');
    expect(providers.find((p) => p.id === 'anthropic')).toMatchObject({ configured: true, keyHint: NEW_KEY.slice(-4) });
    expect(providers.find((p) => p.id === 'openai')).toMatchObject({ configured: false });
    expect(await phone.text()).not.toMatch(/SECRET/);
    await phone.check('24-settings-ai');
    await back();

    // Business identity: loads and saves.
    await open('Business identity');
    expect(await page.getByLabel('Business name').inputValue()).toBe('Larkspur Software LLC');
    await page.getByLabel(/^Phone/).fill('+1 555 0100');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await h.waitFor(async () => (await api.settings()).business.phone === '+1 555 0100', { message: 'the phone number to be saved' });
    await phone.check('25-settings-business');
    await back();

    // Product: the real campaign, its file and the brief.
    await open('Product');
    expect(await page.getByLabel('Product name').inputValue()).toBe('Larkspur');
    await waitForText(page.getByRole('region', { name: 'Sources' }), /sales-notes\.txt/);
    await waitForText(page.getByRole('region', { name: 'Product brief' }), new RegExp(BRIEF.oneLiner));
    await phone.check('26-settings-product');
    await back();

    // Accounts: the account the agent created; its password on request.
    await open('Accounts');
    const accounts = page.getByRole('list', { name: 'Accounts' });
    await waitForText(accounts, /Demo board[\s\S]*hello@larkspur\.example/);
    const [account] = await h.api.get<AccountEntry[]>('/api/accounts');
    const password = (await h.api.post<{ password: string }>(`/api/accounts/${account!.id}/reveal`)).password;
    expect(await phone.text()).not.toContain(password);
    await accounts.getByRole('button', { name: 'Show password' }).first().click();
    await waitForText(accounts, new RegExp(password.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await phone.check('27-settings-accounts');
    await back();

    // Browser: status, restart.
    await open('Browser');
    const status = page.getByRole('region', { name: 'Status' });
    await waitForText(status, /Running/);
    await status.getByRole('button', { name: 'Restart browser' }).click();
    const confirm = page.getByRole('dialog');
    if (await confirm.count()) await confirm.getByRole('button', { name: /Restart/ }).click();
    await h.waitFor(async () => (await h.api.get<{ running: boolean }>('/api/browser')).running, { timeout: 60_000, message: 'the browser to run again' });
    await waitForText(status, /Running/);
    await phone.check('28-settings-browser');
    await back();

    // Notifications: loads.
    await open('Notifications');
    await phone.check('29-settings-notifications');
    await back();

    // Security and system: change the password, then sign in again with the new one.
    await open('Security and system');
    await waitForText(page.getByRole('region', { name: 'Health' }), /Storage|Version/);
    await page.getByLabel('Current password').fill(PASSWORD);
    await page.getByLabel('New password', { exact: true }).fill(NEW_PASSWORD);
    await page.getByLabel('Repeat the new password').fill(NEW_PASSWORD);
    await page.getByRole('button', { name: 'Change password' }).click();
    await page.getByText(/password (was )?changed|changed your password/i).first().waitFor();
    await phone.check('30-settings-system');
    expect((await h.api.request('POST', '/api/auth/login', { password: NEW_PASSWORD })).status).toBe(200);
  }, 300_000);

  it('9. sign out and in again; an expired or missing session lands on the sign-in screen', async () => {
    const { page } = phone;
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('button', { name: /Sign in/ }).waitFor();
    await phone.check('31-signed-out');

    phone.allow(401, '/api/auth/login');
    await page.getByRole('textbox', { name: 'Password' }).fill(PASSWORD);
    await page.getByRole('button', { name: /Sign in/ }).click();
    await page.getByRole('alert').first().waitFor();
    phone.strict();
    await page.getByRole('textbox', { name: 'Password' }).fill(NEW_PASSWORD);
    await page.getByRole('button', { name: /Sign in/ }).click();
    // Back where the owner was when they signed out.
    await page.getByRole('heading', { level: 1, name: 'Security and system' }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/settings/system');

    // A deep link reloads into the app.
    await phone.goto('/results/leads');
    await page.getByRole('heading', { level: 1, name: 'Results' }).waitFor();
    await phone.verify('deep link');

    // The session expires (the cookie is gone): the next call lands on the sign-in screen, not a broken page.
    await phone.context.clearCookies();
    phone.allow(401, /^\/api\//);
    await nav(phone, 'Work').catch(() => undefined);
    await page.getByRole('button', { name: /Sign in/ }).waitFor({ timeout: 30_000 });
    await phone.check('32-session-expired');
    // A missing session on a deep link: straight to the sign-in screen.
    await phone.goto('/settings/ai');
    await page.getByRole('button', { name: /Sign in/ }).waitFor();
    await phone.verify('missing session');
    phone.strict();

    await waitResting();
    expect(h.llm.scriptErrors).toEqual([]);
    expect(h.llm.unscripted.map(describeCall)).toEqual([]);
    expect(h.llm.pending).toEqual([]);
    expect(openai.calls).toEqual([]);
    // The keys the owner typed never reached a log line.
    for (const key of [API_KEY, NEW_KEY, OPENAI_KEY]) expect(h.logs.join('\n')).not.toContain(key);
  }, 180_000);
});
