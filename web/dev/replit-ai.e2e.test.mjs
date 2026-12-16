// End-to-end tests of the "who pays for the AI" choice in Chromium against the mock backend: the first-run wizard on
// Replit offers Replit credits first and continues without a key; Settings switches between Replit credits and the
// owner's own keys (keys stay saved, model choices follow the source, spend says where it was billed); without Replit
// AI a single line says how to get it. Each screen is also captured at 390x844 and 1280x800 in light and dark theme
// into RM_SHOTS_DIR (when set) for a visual check.
// Builds the app into a temp dir first (or uses RM_WEB_DIST when set to an existing build).
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startMockServer } from './mock-server.mjs';
import { loadChromium } from './playwright.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const SHOTS = process.env.RM_SHOTS_DIR || null;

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
  if (SHOTS) await mkdir(SHOTS, { recursive: true });
  mock = await startMockServer({ webDir, tickMs: 0 });
  browser = await loadChromium().launch();
});

afterAll(async () => {
  await browser?.close();
  await mock?.close();
  if (builtDir) await rm(builtDir, { recursive: true, force: true });
});

async function open(device, scenario, theme = 'light') {
  mock.reset(scenario);
  context = await browser.newContext({ ...device, baseURL: mock.url, reducedMotion: 'reduce', colorScheme: theme });
  await context.addInitScript((t) => localStorage.setItem('rm.theme', t), theme);
  page = await context.newPage();
  pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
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

async function shot(name) {
  if (!SHOTS) return;
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

/** First run up to the AI step: setup code and password. */
async function toAiStep() {
  await page.goto('/');
  await page.getByLabel('One-time setup code').fill('123456');
  await page.getByLabel('Password', { exact: true }).fill('a long enough password');
  await page.getByLabel('Repeat the password').fill('a long enough password');
  await page.getByRole('button', { name: /Continue|Create|Set/ }).first().click();
  await page.getByRole('heading', { name: 'Choose the AI' }).waitFor();
}

describe('first-run wizard on Replit', () => {
  for (const [label, device] of [
    ['phone', PHONE],
    ['desktop', DESKTOP],
  ]) {
    it(`offers Replit credits first and continues without a key (${label})`, async () => {
      await open(device, 'replit-fresh');
      await toAiStep();
      const radios = page.getByRole('radio');
      expect(await radios.count()).toBe(2);
      const replit = page.getByRole('radio', { name: /Use Replit credits/ });
      await expect.poll(() => replit.isChecked()).toBe(true);
      expect(await radios.first().getAttribute('value')).toBe('replit');
      await page.getByText("No API key needed. Replit bills the AI usage to your Replit account at the providers' prices.").waitFor();
      // No key cards while Replit is chosen; Continue is available at once.
      expect(await page.getByLabel('API key', { exact: true }).count()).toBe(0);
      await shot(`wizard-replit-${label}-light`);

      // Own keys: the key cards appear and Continue waits for a key.
      await page.getByRole('radio', { name: /Use my own API keys/ }).check();
      await page.getByLabel('API key', { exact: true }).first().waitFor();
      expect(await page.getByRole('button', { name: 'Continue' }).isDisabled()).toBe(true);
      await page.getByRole('radio', { name: /Use Replit credits/ }).check();
      await page.getByRole('button', { name: 'Continue' }).click();
      await until(() => mock.state.settings.aiSource === 'replit');
      await page.getByRole('heading', { name: 'What are you selling?', level: 1 }).waitFor();
      expect(Object.keys(mock.state.keys)).toEqual([]);
    });
  }

  it('looks right in the dark theme too', async () => {
    await open(PHONE, 'replit-fresh', 'dark');
    await toAiStep();
    await shot('wizard-replit-phone-dark');
    await open(DESKTOP, 'replit-fresh', 'dark');
    await toAiStep();
    await shot('wizard-replit-desktop-dark');
  });

  it('without Replit AI the step is the key step it always was', async () => {
    await open(DESKTOP, 'fresh');
    await page.goto('/');
    await page.getByLabel('One-time setup code').fill('123456');
    await page.getByLabel('Password', { exact: true }).fill('a long enough password');
    await page.getByLabel('Repeat the password').fill('a long enough password');
    await page.getByRole('button', { name: /Continue|Create|Set/ }).first().click();
    await page.getByRole('heading', { name: 'Connect an AI provider' }).waitFor();
    expect(await page.getByRole('radio').count()).toBe(0);
  });
});

describe('Settings: who pays for the AI', () => {
  it('switches between Replit credits and own keys; keys stay, models and spend follow', async () => {
    await open(DESKTOP, 'replit');
    await page.goto('/settings/ai');
    await page.getByRole('heading', { name: 'Who pays for the AI' }).waitFor();
    await expect.poll(() => page.getByRole('radio', { name: /Use Replit credits/ }).isChecked()).toBe(true);
    // What Replit cannot do here, said where the owner sees it.
    await page.getByText(/YouTube video analysis and deep research are not available with the AI configured now/).waitFor();
    // The model choice follows Replit: its defaults and catalogue.
    await until(async () => (await page.locator('#model-agent option').first().innerText()) === 'Automatic: claude-opus-5');
    expect(await page.locator('#model-agent optgroup').evaluateAll((g) => g.map((x) => x.label))).toEqual(['Anthropic (Claude)', 'OpenAI (GPT)', 'Google (Gemini)']);
    await page.getByText('Runs on Replit credits now; your key is kept.').waitFor();
    // Spend says where usage was billed.
    const byModel = page.getByRole('list', { name: 'Spend by model' });
    await byModel.waitFor();
    expect((await byModel.getByRole('listitem').allInnerTexts()).some((r) => /claude-opus-5[\s\S]*Replit credits/.test(r))).toBe(true);
    await page.getByText(/Billed to Replit credits: \$\d/).waitFor();
    await shot('settings-replit-desktop-light');

    // A Replit pin is a Replit pin: the own-key pins stay untouched.
    await page.locator('#model-fast').selectOption('anthropic:claude-sonnet-5');
    await until(() => mock.state.settings.replitModels?.fast?.model === 'claude-sonnet-5');
    expect(mock.state.settings.models).toEqual({});

    await page.getByRole('radio', { name: /Use my own API keys/ }).check();
    await until(() => mock.state.settings.aiSource === 'keys');
    await page.getByText('The AI now runs on your own API keys').waitFor();
    await until(async () => (await page.locator('#model-agent option').first().innerText()) === 'Automatic: Claude Sonnet');
    await page.getByText('Runs on your own key now.').waitFor();
    expect(mock.state.keys.anthropic).toBeTruthy();

    await page.getByRole('radio', { name: /Use Replit credits/ }).check();
    await until(() => mock.state.settings.aiSource === 'replit');
    await until(async () => (await page.locator('#model-fast option:checked').innerText()) === 'claude-sonnet-5');
  });

  it('fits a phone, in both themes', async () => {
    for (const theme of ['light', 'dark']) {
      await open(PHONE, 'replit', theme);
      await page.goto('/settings/ai');
      await page.getByRole('heading', { name: 'Who pays for the AI' }).waitFor();
      await until(async () => (await page.locator('#model-agent option').first().innerText()).startsWith('Automatic'));
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      await shot(`settings-replit-phone-${theme}`);
      await context.close();
    }
    await open(DESKTOP, 'replit', 'dark');
    await page.goto('/settings/ai');
    await page.getByRole('heading', { name: 'Who pays for the AI' }).waitFor();
    await shot('settings-replit-desktop-dark');
  });

  it('without Replit AI shows one line instead of the switch', async () => {
    await open(DESKTOP, 'ready');
    await page.goto('/settings/ai');
    await page.getByRole('heading', { name: 'AI and spend', level: 1 }).waitFor();
    await page.getByTestId('replit-ai-hint').waitFor();
    expect(await page.getByTestId('replit-ai-hint').innerText()).toMatch(/possible when Rainmaker runs on Replit/);
    expect(await page.getByRole('heading', { name: 'Who pays for the AI' }).count()).toBe(0);
    expect(await page.getByRole('radio', { name: /Use Replit credits/ }).count()).toBe(0);
  });
});
