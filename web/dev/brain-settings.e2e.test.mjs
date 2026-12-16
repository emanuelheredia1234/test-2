// End-to-end tests of the Settings and Brain screens in Chromium against the mock backend: saving and validating
// settings, the accounts vault (reveal and auto-hide), provider key removal, model pins, browser sign-out,
// password change errors, and the memory library (search, filter, add, archive) and "Teach it".
// Builds the app into a temp dir first (or uses RM_WEB_DIST when set to an existing build).
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startMockServer } from './mock-server.mjs';
import { loadChromium } from './playwright.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

let builtDir = null;
let mock;
let browser;
let context;
let page;
let pageErrors;

beforeAll(async () => {
  let webDir = process.env.RM_WEB_DIST;
  if (!webDir) {
    builtDir = await mkdtemp(path.join(os.tmpdir(), 'rm-dist-'));
    execFileSync(process.execPath, [path.join(repoRoot, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', builtDir, '--emptyOutDir', '--logLevel', 'error'], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
    webDir = builtDir;
  }
  mock = await startMockServer({ webDir, tickMs: 0 });
  browser = await loadChromium().launch();
});

afterAll(async () => {
  await browser?.close();
  await mock?.close();
  if (builtDir) await rm(builtDir, { recursive: true, force: true });
});

async function open(device, scenario = 'ready') {
  mock.reset(scenario);
  context = await browser.newContext({ ...device, baseURL: mock.url, reducedMotion: 'reduce' });
  page = await context.newPage();
  pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  // Expected 4xx answers (a wrong password) log as resource errors; anything else is a real console error.
  page.on('console', (m) => m.type() === 'error' && !m.text().startsWith('Failed to load resource') && pageErrors.push(m.text()));
}

afterEach(async () => {
  await context?.close();
  context = null;
  expect(pageErrors).toEqual([]);
});

async function until(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${String(check).replace(/\s+/g, ' ')}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

const section = async (id, heading) => {
  await page.goto(`/settings/${id}`);
  await page.getByRole('heading', { name: heading, level: 1 }).waitFor();
};

describe('Settings', () => {
  it('lists every section on a phone and opens one', async () => {
    await open(PHONE);
    await page.goto('/settings');
    for (const name of ['Product', 'AI and spend', 'Autonomy and limits', 'Business identity', 'Accounts', 'Browser', 'Notifications', 'Security and system']) {
      await page.getByRole('link', { name: new RegExp(`^${name}`) }).waitFor();
    }
    await page.getByRole('link', { name: /^Business identity/ }).click();
    await page.getByRole('heading', { name: 'Business identity', level: 1 }).waitFor();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await page.getByRole('link', { name: 'All settings' }).click();
    await page.getByRole('link', { name: /^Accounts/ }).waitFor();
  });

  it('saves the business identity and validates the e-mail inline', async () => {
    await open(DESKTOP);
    await section('business', 'Business identity');
    const email = page.getByLabel('Contact e-mail it may use');
    await email.fill('not-an-email');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await until(async () => (await email.getAttribute('aria-invalid')) === 'true');
    expect(await email.evaluate((el) => el === document.activeElement)).toBe(true);
    await email.fill('hello@sproutplanner.example');
    await page.getByLabel('Your name').fill('Maya Green');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await until(() => mock.state.settings.business.ownerName === 'Maya Green');
    expect(mock.state.settings.business.email).toBe('hello@sproutplanner.example');
    await until(async () => (await page.getByRole('button', { name: 'Save changes' }).count()) === 0);
  });

  it('rejects an out-of-range budget and saves a valid one', async () => {
    await open(DESKTOP);
    await section('autonomy', 'Autonomy and limits');
    const budget = page.getByLabel('Daily AI budget (USD)');
    await budget.fill('20000');
    const card = page.locator('#budget');
    await card.getByRole('button', { name: 'Save changes' }).click();
    await page.getByText('Use an amount between $0 and $10,000.').waitFor();
    expect(mock.state.settings.dailyBudgetUsd).toBe(8);
    await budget.fill('12,5');
    await card.getByRole('button', { name: 'Save changes' }).click();
    await until(() => mock.state.settings.dailyBudgetUsd === 12.5);
    await page.getByRole('radio', { name: /Supervised/ }).check();
    await page.locator('#independence').getByRole('button', { name: 'Save changes' }).click();
    await until(() => mock.state.settings.autonomy === 'supervised');
  });

  it('reveals an account password only on request and hides it again', async () => {
    await open(DESKTOP);
    await section('accounts', 'Accounts');
    expect(await page.getByText('mock-only-password').count()).toBe(0);
    await page.getByRole('button', { name: 'Show password' }).first().click();
    await page.getByText('mock-only-password').waitFor();
    await page.getByRole('button', { name: 'Hide password' }).click();
    await until(async () => (await page.getByText('mock-only-password').count()) === 0);
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
    expect(stored).not.toContain('mock-only-password');
  });

  it('adds an account and removes one after confirming', async () => {
    await open(PHONE);
    await section('accounts', 'Accounts');
    const before = mock.state.accounts.length;
    await page.getByRole('button', { name: 'Add account' }).first().click();
    const sheet = page.getByRole('dialog');
    await sheet.getByLabel('Site').fill('https://www.etsy.com/signin');
    await sheet.getByLabel('User name or e-mail').fill('shop@sproutplanner.example');
    await sheet.getByLabel('Password', { exact: true }).fill('correct horse battery');
    await sheet.getByRole('button', { name: 'Add account' }).click();
    await until(() => mock.state.accounts.length === before + 1);
    expect(mock.state.accounts.some((a) => a.site === 'etsy.com')).toBe(true);
    await page.getByRole('heading', { name: /etsy/i }).waitFor();

    await page.getByRole('button', { name: /^Remove/ }).first().click();
    const confirm = page.getByRole('dialog');
    await confirm.waitFor();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    expect(mock.state.accounts.length).toBe(before + 1);
    await page.getByRole('button', { name: /^Remove/ }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: /^Remove/ }).click();
    await until(() => mock.state.accounts.length === before);
  });

  it('asks before removing a provider key, and pins and unpins a model', async () => {
    await open(DESKTOP);
    await section('ai', 'AI and spend');
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByText(/Remove the Anthropic \(Claude\) key\?/).waitFor();
    await page.getByRole('button', { name: 'Keep it' }).click();
    expect(mock.state.keys.anthropic).toBeTruthy();

    const agent = page.locator('#model-agent');
    await until(async () => (await agent.locator('option').count()) > 2);
    await agent.selectOption('google:gemini-pro');
    await until(() => mock.state.settings.models?.agent?.model === 'gemini-pro');
    await page.getByText('Pinned', { exact: true }).waitFor();
    await agent.selectOption('');
    await until(() => !mock.state.settings.models?.agent);

    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('button', { name: 'Remove key' }).click();
    await until(() => !mock.state.keys.anthropic);
  });

  it('shows the automatic model from the server order and spend per model from the usage records', async () => {
    await open(DESKTOP);
    await section('ai', 'AI and spend');
    // Anthropic and Google have keys: Anthropic comes first for the agent, Google for research and images.
    await until(async () => (await page.locator('#model-agent option').first().innerText()) === 'Automatic: Claude Sonnet');
    expect(await page.locator('#model-research option').first().innerText()).toBe('Automatic: Gemini Pro');
    expect(await page.locator('#model-image option').first().innerText()).toMatch(/^Automatic: Gemini.*Image/i);
    const byModel = page.getByRole('list', { name: 'Spend by model' });
    await byModel.waitFor();
    const rows = await byModel.getByRole('listitem').allInnerTexts();
    expect(rows[0]).toMatch(/Claude Sonnet[\s\S]*\$2\.\d\d · \d+ calls[\s\S]*Agent and fast helper/);
    expect(rows.some((r) => /Gemini Flash[\s\S]*Fast helper/.test(r))).toBe(true);
    await page.getByText(/over \d+ AI calls\./).waitFor();
    await page.getByRole('heading', { name: 'By model · last 30 days' }).waitFor();
  });

  it('sends a test notification to the saved webhook and shows the answer', async () => {
    await open(PHONE);
    await section('notifications', 'Notifications');
    const test = page.getByRole('button', { name: 'Send a test' });
    expect(await test.isDisabled()).toBe(true);
    await page.getByText('Save an address first, then send a test.').waitFor();
    const address = page.getByLabel('Webhook address');
    await address.fill('https://hooks.example.com/rainmaker');
    await page.getByText('Save your change first: the test goes to the saved address.').waitFor();
    expect(await test.isDisabled()).toBe(true);
    await page.getByRole('button', { name: 'Save changes' }).click();
    await until(() => mock.state.settings.notifyWebhookUrl === 'https://hooks.example.com/rainmaker');
    await until(async () => !(await test.isDisabled()));
    await test.click();
    await page.getByText('Sent. The webhook accepted the message (HTTP 200 OK).').waitFor();

    await address.fill('https://hooks.example.com/fail');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await until(() => mock.state.settings.notifyWebhookUrl === 'https://hooks.example.com/fail');
    await until(async () => !(await test.isDisabled()));
    await test.click();
    await page.getByText(/The webhook refused the message \(HTTP 404 Not Found\)/).waitFor();
  });

  it('warns before signing the browser out of every site', async () => {
    await open(DESKTOP);
    await section('browser', 'Browser');
    await page.getByRole('button', { name: 'Sign out of all sites' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('Sign out of every site?').waitFor();
    await dialog.getByRole('button', { name: 'Sign out of all sites' }).click();
    await until(async () => (await page.getByRole('dialog').count()) === 0);
  });

  it('shows a wrong current password inline', async () => {
    await open(DESKTOP);
    await section('system', 'Security and system');
    await page.getByLabel('Current password').fill('not-it-at-all');
    await page.getByLabel('New password', { exact: true }).fill('a much better password');
    await page.getByLabel('Repeat the new password').fill('a much better password');
    await page.getByRole('button', { name: 'Change password' }).click();
    await page.getByText('That is not your current password.').waitFor();
    expect(mock.state.password).toBe('demo-password');
  });
});

describe('Brain', () => {
  it('filters, searches and opens a memory', async () => {
    await open(DESKTOP);
    await page.goto('/brain');
    const list = page.getByRole('list', { name: 'Memories' });
    await list.waitFor();
    const total = await list.getByRole('listitem').count();
    expect(total).toBe(mock.state.memories.filter((m) => m.status === 'active').length);

    await page.getByRole('group', { name: 'Filter by kind' }).getByRole('button', { name: /^Facts/ }).click();
    await until(async () => (await list.getByRole('listitem').count()) === mock.state.memories.filter((m) => m.kind === 'fact').length);

    await page.getByRole('group', { name: 'Filter by kind' }).getByRole('button', { name: /^All/ }).click();
    await page.getByLabel('Search memories').fill('pinterest');
    await until(async () => (await list.getByRole('listitem').count()) === 1);
    await list.getByRole('button').first().click();
    const sheet = page.getByRole('dialog');
    await sheet.getByText('Where it came from').waitFor();
    await sheet.getByRole('button', { name: 'Close' }).first().click();

    await page.getByLabel('Search memories').fill('zzz-no-such-thing');
    await page.getByText(/Nothing matches/).waitFor();
  });

  it('adds a memory and archives it', async () => {
    await open(PHONE);
    await page.goto('/brain');
    await page.getByRole('list', { name: 'Memories' }).waitFor();
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    const sheet = page.getByRole('dialog');
    await sheet.getByLabel('Title').fill('Answer within an hour');
    await sheet.getByLabel('What it should remember').fill('Replies sent within an hour of a post get **twice** the upvotes.');
    await sheet.getByRole('button', { name: 'Add memory' }).click();
    await until(() => mock.state.memories.some((m) => m.title === 'Answer within an hour'));
    const created = mock.state.memories.find((m) => m.title === 'Answer within an hour');
    expect(created.createdBy).toBe('owner');

    await until(async () => (await page.getByRole('dialog').count()) === 0);
    await page.getByRole('button', { name: /Answer within an hour/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).click();
    await until(() => mock.state.memories.find((m) => m.id === created.id)?.status === 'archived');
    await page.getByRole('radio', { name: 'Archived' }).click();
    await page.getByRole('button', { name: /Answer within an hour/ }).waitFor();
  });

  it('queues a learning task from a link and links to Work', async () => {
    await open(DESKTOP);
    await page.goto('/brain');
    await page.getByLabel('Link to study').fill('not a link');
    await page.getByRole('button', { name: 'Start studying' }).click();
    await page.getByText('That does not look like a web address.').waitFor();
    await page.getByLabel('Link to study').fill('youtube.com/watch?v=abc123');
    await page.getByText('YouTube video: it watches it and takes notes.').waitFor();
    await page.getByRole('button', { name: 'Start studying' }).click();
    await page.getByText('Added to its work').waitFor();
    const task = mock.state.tasks.find((t) => t.kind === 'learning' && t.title.includes('youtube.com'));
    expect(task?.priority).toBe(70);
    await page.getByRole('link', { name: 'See it in Work' }).click();
    await until(async () => new URL(page.url()).pathname === '/work' && new URL(page.url()).searchParams.get('task') === task.id);
  });

  it('shows the empty library with a next step', async () => {
    await open(PHONE);
    mock.state.memories = [];
    await page.goto('/brain');
    await page.getByText('Nothing learned yet').waitFor();
    await page.getByRole('button', { name: 'Add a memory' }).waitFor();
  });
});
