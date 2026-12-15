#!/usr/bin/env node
// Screenshots every dashboard screen at 390×844 and 1280×800 in light and dark, against the mock server.
//
//   npx vite build && node web/dev/screenshots.mjs --out /tmp/rainmaker-shots [--web dist/web] [--only home,live]
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startMockServer } from './mock-server.mjs';
import { loadChromium } from './playwright.mjs';

const VIEWPORTS = {
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
};

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const out = path.resolve(args.out ?? path.join(os.tmpdir(), 'rainmaker-screenshots'));
const only = args.only ? new Set(args.only.split(',')) : null;
const want = (name) => !only || only.has(name);

const settle = (page, ms = 700) => page.waitForTimeout(ms);

/** [name, scenario, steps(page, kind)]; each runs in a fresh context against a freshly reset mock. */
const SHOTS = [
  ['home', 'ready', async (page) => {
    await page.goto('/');
    await page.getByRole('heading', { name: 'Activity' }).waitFor();
    await settle(page, 1200);
  }, { fullPage: true }],
  ['live', 'ready', async (page) => {
    await page.goto('/live');
    await page.waitForFunction(() => (document.querySelector('canvas')?.width ?? 0) > 300);
    await settle(page, 900);
  }],
  ['live-driving', 'ready', async (page, kind) => {
    await page.goto('/live');
    await page.waitForFunction(() => (document.querySelector('canvas')?.width ?? 0) > 300);
    await page.getByRole('button', { name: 'Take control', exact: true }).click();
    await page.getByText(/you.re driving/i).first().waitFor();
    if (kind === 'phone') await page.getByRole('button', { name: /keyboard/i }).first().click().catch(() => {});
    await settle(page, 900);
  }],
  ['chat', 'ready', async (page) => {
    await page.goto('/chat');
    await page.getByRole('log').waitFor();
    await settle(page, 900);
  }],
  ['chat-replying', 'ready', async (page) => {
    await page.goto('/chat');
    await page.getByRole('log').waitFor();
    await page.getByLabel('Message to the agent').fill('What are you doing right now?');
    await page.getByRole('button', { name: 'Send' }).click();
    await page.getByText('The agent is writing a reply…').waitFor({ timeout: 5000 });
    await settle(page, 300);
  }],
  ['more', 'ready', async (page) => { await page.goto('/more'); await settle(page); }],
  ['results', 'ready', async (page) => { await page.goto('/results'); await settle(page); }],
  ['settings', 'ready', async (page) => { await page.goto('/settings'); await settle(page); }],
  ['login', 'login', async (page) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Sign in' }).waitFor();
    await page.getByLabel('Password', { exact: true }).fill('not-the-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('alert').first().waitFor();
    await settle(page, 300);
  }],
  ['setup-1-password', 'fresh', async (page) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Create password' }).waitFor();
    await settle(page, 300);
  }, { fullPage: true }],
  ['setup-2-keys', 'fresh', async (page) => {
    await page.goto('/');
    await page.getByLabel('One-time setup code').fill('123456');
    await page.getByLabel('Password', { exact: true }).fill('green-tomatoes-42');
    await page.getByLabel('Repeat the password').fill('green-tomatoes-42');
    await page.getByRole('button', { name: 'Create password' }).click();
    await page.getByRole('button', { name: 'Continue' }).waitFor();
    await settle(page, 300);
  }, { fullPage: true }],
  ['setup-3-product', 'fresh', async (page) => {
    await page.goto('/');
    await page.getByLabel('One-time setup code').fill('123456');
    await page.getByLabel('Password', { exact: true }).fill('green-tomatoes-42');
    await page.getByLabel('Repeat the password').fill('green-tomatoes-42');
    await page.getByRole('button', { name: 'Create password' }).click();
    await page.getByLabel('API key').first().fill('sk-mock-0123456789abcdefghij');
    await page.getByRole('button', { name: 'Save key' }).first().click();
    await page.getByText(/Connected/).first().waitFor();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('What counts as a sale?').waitFor();
    await settle(page, 300);
  }, { fullPage: true }],
  ['setup-4-business', 'fresh', async (page) => {
    await page.goto('/');
    await page.getByLabel('One-time setup code').fill('123456');
    await page.getByLabel('Password', { exact: true }).fill('green-tomatoes-42');
    await page.getByLabel('Repeat the password').fill('green-tomatoes-42');
    await page.getByRole('button', { name: 'Create password' }).click();
    await page.getByLabel('API key').first().fill('sk-mock-0123456789abcdefghij');
    await page.getByRole('button', { name: 'Save key' }).first().click();
    await page.getByText(/Connected/).first().waitFor();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Website').fill('sproutplanner.example');
    await page.getByLabel('What counts as a sale?').fill('Buy the $19 printable planner');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: 'Start selling' }).waitFor();
    await settle(page, 300);
  }, { fullPage: true }],
];

async function main() {
  await mkdir(out, { recursive: true });
  const mock = await startMockServer({ webDir: args.web ? path.resolve(args.web) : undefined, tickMs: 2500, chatDelays: { start: 400, reply: 6000 } });
  const browser = await loadChromium().launch();
  const written = [];
  const failures = [];
  try {
    for (const [name, scenario, steps, opts = {}] of SHOTS) {
      if (!want(name)) continue;
      for (const [kind, device] of Object.entries(VIEWPORTS)) {
        for (const theme of ['light', 'dark']) {
          mock.reset(scenario);
          const context = await browser.newContext({ ...device, colorScheme: theme, reducedMotion: 'reduce', baseURL: mock.url });
          const page = await context.newPage();
          const errors = [];
          page.on('pageerror', (e) => errors.push(e.message));
          // Expected 4xx responses (wrong password, 401 probes) show up as resource errors; only script errors count.
          page.on('console', (m) => m.type() === 'error' && !m.text().startsWith('Failed to load resource') && errors.push(m.text()));
          const file = path.join(out, `${name}-${kind}-${theme}.png`);
          try {
            await steps(page, kind);
            if (opts.fullPage) {
              // Grow the viewport to the content instead of fullPage capture, so fixed and measured elements lay out
              // exactly as on a tall screen.
              const height = await page.evaluate(() => document.documentElement.scrollHeight);
              await page.setViewportSize({ width: device.viewport.width, height: Math.min(height, 9000) });
              await settle(page, 500);
            }
            await page.screenshot({ path: file });
            written.push(file);
            if (errors.length) failures.push(`${name}/${kind}/${theme}: console: ${errors.join(' | ')}`);
          } catch (err) {
            failures.push(`${name}/${kind}/${theme}: ${err.message.split('\n')[0]}`);
            await page.screenshot({ path: file.replace('.png', '-FAILED.png') }).catch(() => {});
          }
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
    await mock.close();
  }
  process.stdout.write(`${written.join('\n')}\n`);
  if (failures.length) {
    process.stderr.write(`\n${failures.join('\n')}\n`);
    process.exitCode = 1;
  }
}

await main();
