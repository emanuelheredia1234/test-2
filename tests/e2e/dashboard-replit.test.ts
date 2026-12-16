import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AiStatus, AppSettings, Campaign, ProviderStatus, Task } from '../../shared/types';
import { buildDashboard, DESKTOP, OwnerBrowser, PHONE, waitForText, type Screen } from './dashboard-browser';
import { CHROMIUM_AVAILABLE, startE2E, type E2E } from './harness';
import { QUIET_SETTINGS } from './owner-loop';
import { RequestView } from './scripted-provider';
import { describeCall, isRun } from './si-story';

/**
 * Replit AI in the real dashboard on the real server: a new owner on Replit (Replit AI Integrations detected, no key
 * of their own) chooses "Use Replit credits" in the wizard and starts without a key; the agent onboards and works,
 * billed to Replit. In Settings the owner sees who pays, adds an own key (still on Replit until switched), switches to
 * their own keys (the next task runs on the key) and back; the key stays saved. The gateway's token and address never
 * reach a screen. The scripted vendor stands in for Anthropic through both adapters (see tests/e2e/replit-ai.test.ts).
 */

const PASSWORD = 'replit owner password 1';
const GATEWAY = { apiKey: 'replit-gateway-token-dash-SECRET', baseUrl: 'http://127.0.0.1:1/modelfarm/anthropic' };
const OWN_KEY = 'sk-ant-own-dashboard-0123456789SECRET';
const TASK_A = 'Replit A: list three dog-walker forums';
const TASK_B = 'Replit B: draft a welcome e-mail';
const PARKED = 'Answer replies on Murmur (next week)';
const FINISH = (summary: string) => [{ name: 'finish', args: { status: 'done', summary } }];

const BRIEF = {
  name: 'Larkspur',
  oneLiner: 'Booking and billing app for independent dog walkers',
  description: 'Clients book walks from a shared link; invoices go out automatically every Friday.',
  category: 'Business software for pet-care services',
  audience: ['Independent dog walkers'],
  painPoints: ['Chasing unpaid invoices'],
  benefits: ['Saves around four hours of admin a week'],
  features: ['Online booking'],
  pricing: 'Solo $19/month',
  offer: '14-day free trial',
  proof: [],
  objections: [],
  differentiators: [],
  tone: 'Friendly',
  keywords: [],
  constraints: [],
  unknowns: [],
};

describe.skipIf(!CHROMIUM_AVAILABLE)('the real dashboard on Replit AI: start without a key, then switch to an own key', () => {
  let h: E2E;
  let web: ReturnType<typeof buildDashboard>;
  let owner: OwnerBrowser;
  let phone: Screen;
  let campaign: Campaign;

  beforeAll(async () => {
    web = buildDashboard();
    h = await startE2E({ config: { webDir: web.dir, replitAi: { anthropic: GATEWAY }, isReplit: true }, settings: QUIET_SETTINGS });
    owner = await OwnerBrowser.launch(h);
    h.llm.json('product brief', BRIEF, { match: (v) => v.system.includes('product brief') });
    h.llm.steps(isRun('onboard'), [
      {
        name: 'onboard: tasks',
        reply: [
          { name: 'update_strategy', args: { strategy: '## Plan\n- Segment: independent dog walkers.\n- Channel: dog-walker forums first, then Murmur.\n- Metric: trial sign-ups.' } },
          { name: 'add_task', args: { title: TASK_A, description: 'Find three forums.', kind: 'research', priority: 90 } },
          { name: 'add_task', args: { title: PARKED, description: 'Check replies.', kind: 'engage', priority: 40, delay_hours: 72 } },
        ],
      },
      { name: 'onboard: finish', reply: FINISH('Plan written.') },
    ]);
    h.llm.step('A: finish', FINISH('Found three forums (through Replit).'), { match: isRun('task', TASK_A) });
  }, 240_000);

  afterAll(async () => {
    await phone?.close().catch(() => undefined);
    await owner?.close();
    await h?.stop();
    web?.cleanup();
  }, 120_000);

  const ai = () => h.api.get<AiStatus>('/api/ai');

  async function waitTask(title: string): Promise<Task> {
    return h.waitForApi<Task[], Task>('/api/tasks?limit=500', (ts) => ts.find((t) => t.title === title && ['done', 'failed', 'blocked'].includes(t.status)), {
      timeout: 180_000,
      message: () => `task "${title}" to end; pending script: ${h.llm.pending.join(', ')}`,
    });
  }

  /** Nothing of the gateway's credentials on the screen or in the page's own copy of the server state. */
  async function expectNoGateway(s: Screen): Promise<void> {
    const html = await s.page.content();
    const text = await s.text();
    for (const secret of [GATEWAY.apiKey, '127.0.0.1:1/modelfarm', OWN_KEY]) {
      expect(text).not.toContain(secret);
      expect(html).not.toContain(secret);
    }
  }

  async function openAiSettings(s: Screen): Promise<void> {
    await s.front();
    await s.page.goto('/settings/ai');
    await s.page.getByRole('heading', { level: 1, name: 'AI and spend' }).waitFor();
  }

  it('1. the wizard offers Replit credits first; the owner continues without any key', async () => {
    phone = await owner.open(PHONE);
    const { page } = phone;
    await phone.goto('/');
    await page.getByLabel('One-time setup code').fill(h.setupCode());
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByLabel('Repeat the password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Create password' }).click();

    await page.getByRole('heading', { name: 'Choose the AI' }).waitFor();
    const choices = page.getByRole('group', { name: 'How should the AI be paid for?' }).getByRole('radio');
    expect(await choices.count()).toBe(2);
    const replit = choices.nth(0);
    expect(await replit.getAttribute('value')).toBe('replit');
    expect(await replit.isChecked()).toBe(true);
    expect(await page.getByRole('textbox', { name: 'API key', exact: true }).count()).toBe(0);
    expect(await page.getByRole('button', { name: 'Continue' }).isDisabled()).toBe(false);
    await expectNoGateway(phone);
    await phone.check('r01-wizard-replit');
    // The other choice shows the key cards; back to Replit and on, without a key.
    await page.getByRole('radio', { name: /^Use my own API keys/ }).check();
    await page.getByRole('textbox', { name: 'API key', exact: true }).first().waitFor();
    expect(await page.getByRole('button', { name: 'Continue' }).isDisabled()).toBe(true);
    await page.getByRole('radio', { name: /^Use Replit credits/ }).check();
    await page.getByRole('button', { name: 'Continue' }).click();

    await page.getByRole('heading', { name: 'What are you selling?' }).waitFor();
    await page.getByLabel('Website').fill(h.sites.business.url('/'));
    await page.getByLabel('What counts as a sale?').fill('A dog walker starts a free trial');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('heading', { name: 'Who does it work for?' }).waitFor();
    await page.getByLabel('Business name').fill('Larkspur Software LLC');
    await page.getByLabel('Contact e-mail it may use').fill('hello@larkspur.example');
    await page.getByRole('button', { name: 'Start selling' }).click();
    await page.getByRole('heading', { level: 1, name: 'Home' }).waitFor({ timeout: 60_000 });

    await h.login(PASSWORD);
    expect((await h.api.get<AppSettings>('/api/settings')).aiSource).toBe('replit');
    expect(await ai()).toMatchObject({ chosen: 'replit', active: 'replit', keys: { providers: [] } });
    expect((await h.api.get<ProviderStatus[]>('/api/providers')).every((p) => !p.configured)).toBe(true);
    [campaign] = await h.api.get<Campaign[]>('/api/campaigns');
    expect(campaign!.status).toBe('active');
  }, 240_000);

  it('2. the agent onboards and works on Replit credits; Home has no "add a key" warning', async () => {
    const done = await waitTask(TASK_A);
    expect(done.status, done.result ?? '').toBe('done');
    expect(h.llm.calls.length).toBeGreaterThan(0);
    expect(h.llm.calls.every((c) => c.via === 'replit')).toBe(true);
    const { page } = phone;
    await phone.front();
    const feed = page.getByRole('region', { name: 'Activity' });
    await waitForText(feed, new RegExp(TASK_A));
    // Every link in the feed names its site (no bare link icon for the browser's blank page).
    for (const text of await feed.getByRole('link').allInnerTexts()) expect(text.trim()).not.toBe('');
    expect(await phone.text()).not.toMatch(/No AI provider key|Needs an AI key|own API keys are selected/);
    await expectNoGateway(phone);
    await phone.check('r02-home-replit');
  }, 240_000);

  it('3. Settings shows who pays: Replit credits, the spend billed there, models Replit offers', async () => {
    const { page } = phone;
    await openAiSettings(phone);
    const who = page.getByRole('region', { name: 'Who pays for the AI' });
    expect(await who.getByRole('radio', { name: /^Use Replit credits/ }).isChecked()).toBe(true);
    await waitForText(who, /Replit credits/);
    // What Replit cannot do is said in a readable sentence ("YouTube", not "youtube").
    await waitForText(who, /Image generation, YouTube video analysis and deep research are not available/);
    const spend = page.getByRole('region', { name: 'Spend' });
    await waitForText(spend.getByRole('list', { name: 'Spend by model' }), /claude-opus-5\b[\s\S]*Replit credits/);
    const anthropic = page.getByRole('region', { name: 'Provider keys' }).locator('div.rounded-card').filter({ hasText: 'Anthropic (Claude)' }).first();
    await waitForText(anthropic, /Runs on Replit credits now/);
    const agentModel = page.getByRole('combobox', { name: 'Agent' });
    await waitForText(agentModel, /Automatic: claude-opus-5\b/);
    await expectNoGateway(phone);
    await phone.check('r03-settings-ai-replit');
  }, 120_000);

  it('4. the owner adds an own key (still Replit), switches to own keys; the next task runs on the key', async () => {
    const { page } = phone;
    const keys = page.getByRole('region', { name: 'Provider keys' });
    const anthropic = keys.locator('div.rounded-card').filter({ hasText: 'Anthropic (Claude)' }).first();
    await anthropic.getByRole('textbox', { name: 'API key', exact: true }).fill(OWN_KEY);
    await anthropic.getByRole('button', { name: 'Save key' }).click();
    await anthropic.getByText(`Connected ····${OWN_KEY.slice(-4)}`).waitFor();
    expect((await ai()).active).toBe('replit'); // saving a key does not switch by itself
    await expectNoGateway(phone);

    const who = page.getByRole('region', { name: 'Who pays for the AI' });
    await who.getByRole('radio', { name: /^Use my own API keys/ }).check();
    await h.waitFor(async () => (await ai()).active === 'keys', { message: 'the switch to own keys' });
    expect(await ai()).toMatchObject({ chosen: 'keys', keys: { providers: ['anthropic'] } });
    await waitForText(page.getByRole('combobox', { name: 'Agent' }), /Automatic: claude-opus-5-5/);
    await phone.check('r04-settings-ai-keys');

    // The next task runs through the own-key adapter.
    h.llm.step('B: finish', FINISH('Drafted the e-mail (own key).'), { match: isRun('task', TASK_B) });
    const before = h.llm.calls.length;
    await page.goto('/work');
    await page.getByRole('button', { name: 'Add a task' }).click();
    const form = page.getByRole('dialog');
    await form.getByLabel('Title').fill(TASK_B);
    await form.getByRole('button', { name: /Add/ }).last().click();
    await form.waitFor({ state: 'detached' });
    const done = await waitTask(TASK_B);
    expect(done.status).toBe('done');
    const runB = h.llm.calls.slice(before).filter((c) => isRun('task', TASK_B)(new RequestView(c.req)));
    expect(runB.map((c) => c.via)).toEqual(['keys']);
    for (const c of h.llm.credentials) expect(c.key).toBe(c.via === 'replit' ? GATEWAY.apiKey : OWN_KEY);

    // The spend view says where each model was billed, and the totals per source.
    await openAiSettings(phone);
    const spend = page.getByRole('region', { name: 'Spend' });
    await waitForText(spend, /Billed to Replit credits: \$[\d.]+; to your own keys: \$[\d.]+/);
    await waitForText(spend.getByRole('list', { name: 'Spend by model' }), /claude-opus-5-5[\s\S]*Own key/);
    await phone.check('r05-settings-spend-both');
  }, 240_000);

  it('5. switching back to Replit keeps the own key saved and shown; the desktop shows the same', async () => {
    const { page } = phone;
    const who = page.getByRole('region', { name: 'Who pays for the AI' });
    await who.getByRole('radio', { name: /^Use Replit credits/ }).check();
    await h.waitFor(async () => (await ai()).active === 'replit', { message: 'the switch back to Replit' });
    const anthropic = page.getByRole('region', { name: 'Provider keys' }).locator('div.rounded-card').filter({ hasText: 'Anthropic (Claude)' }).first();
    await anthropic.getByText(`Connected ····${OWN_KEY.slice(-4)}`).waitFor();
    await waitForText(anthropic, /Runs on Replit credits now; your key is kept/);
    expect((await h.api.get<ProviderStatus[]>('/api/providers')).find((p) => p.id === 'anthropic')).toMatchObject({ configured: true, activeSource: 'replit' });
    await expectNoGateway(phone);
    await phone.check('r06-settings-back-to-replit');

    const desktop = await owner.open(DESKTOP, { storageState: await phone.context.storageState() });
    try {
      await openAiSettings(desktop);
      await waitForText(desktop.page.getByRole('region', { name: 'Who pays for the AI' }), /Replit credits/);
      await expectNoGateway(desktop);
      await desktop.check('r07-settings-ai-desktop');
    } finally {
      await desktop.close();
    }

    expect(h.llm.scriptErrors).toEqual([]);
    expect(h.llm.unscripted.map(describeCall)).toEqual([]);
    expect(h.llm.pending).toEqual([]);
  }, 180_000);
});
