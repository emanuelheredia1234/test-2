// End-to-end tests of the Results and Work screens in Chromium against the mock backend: metrics (range and metric
// switch), the sales webhook key staying hidden until asked, recording a sale, the lead inbox (filter, detail sheet,
// status, notes, live leads), landing pages (sandboxed preview, HTML edit, publish), tracked links (copy, delete),
// the task backlog (add, retry, cancel) and the run step log following live steps. Fails on any page error or
// console error. Builds the app into a temp dir first (or uses RM_WEB_DIST when set to an existing build).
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
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const CAMPAIGN = 'cmp_sprout0001';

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
  mock = await startMockServer({ webDir, tickMs: 0, frameMs: 200, startDelayMs: 100, chatDelays: { start: 150, reply: 500 } });
  browser = await loadChromium().launch();
});

afterAll(async () => {
  await browser?.close();
  await mock?.close();
  if (builtDir) await rm(builtDir, { recursive: true, force: true });
});

async function open(device, scenario = 'ready', extra = {}) {
  mock.reset(scenario);
  context = await browser.newContext({ ...device, baseURL: mock.url, reducedMotion: 'reduce', ...extra });
  page = await context.newPage();
  pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => {
    // A failed network request is logged by the browser itself; the screens report those through toasts.
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) pageErrors.push(m.text());
  });
}

afterEach(async () => {
  await context?.close();
  context = null;
  expect(pageErrors).toEqual([]);
});

const mockPost = (p, body) =>
  fetch(mock.url + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

async function until(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${String(check).replace(/\s+/g, ' ')}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

const byId = (list, id) => list.find((x) => x.id === id);

describe('Results', () => {
  it('switches the range and the charted metric, and keeps the webhook key hidden until asked', async () => {
    await open(DESKTOP);
    await page.goto('/results');
    const chart = page.getByRole('radiogroup', { name: 'Metric shown in the chart' });
    await chart.getByRole('radio', { name: /Visits/ }).waitFor();
    await page.getByRole('heading', { name: 'Visits per day' }).waitFor();
    expect(await chart.getByRole('radio', { name: /Visits/ }).getAttribute('aria-checked')).toBe('true');

    await page.getByRole('radio', { name: '30 days', exact: true }).click();
    await page.getByText('Last 30 days').first().waitFor();
    await chart.getByRole('radio', { name: /Leads/ }).click();
    await page.getByRole('heading', { name: 'Leads per day' }).waitFor();
    expect(await chart.getByRole('radio', { name: /Leads/ }).getAttribute('aria-checked')).toBe('true');

    // The table twin of the chart lists every day of the range.
    await page.getByRole('button', { name: 'Table' }).click();
    expect(await page.locator('table tbody tr').count()).toBe(30);

    // Choices survive a reload (non-secret preferences only).
    await page.reload();
    await page.getByRole('heading', { name: 'Leads per day' }).waitFor();
    expect(await page.getByRole('radio', { name: '30 days', exact: true }).getAttribute('aria-checked')).toBe('true');

    await page.getByText('Count sales automatically').click();
    const key = mock.state.campaigns.find((c) => c.id === CAMPAIGN).webhookKey;
    const code = page.locator('code', { hasText: '/hook/conversion/' });
    await code.waitFor();
    expect(await code.textContent()).not.toContain(key);
    await page.getByRole('button', { name: 'Show the secret key' }).click();
    expect(await code.textContent()).toContain(key);
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
    expect(stored).not.toContain(key);
  });

  it('records a sale by hand and marks the buyer as won', async () => {
    await open(DESKTOP);
    await page.goto('/results');
    const before = mock.state.conversions.length;
    await page.getByRole('button', { name: 'Record a sale' }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Record a sale' });
    await dialog.getByLabel('Amount').fill('abc');
    await dialog.getByRole('button', { name: 'Record sale' }).click();
    await dialog.getByText('Enter an amount such as 19 or 19.90.').waitFor();
    expect(mock.state.conversions.length).toBe(before);

    await dialog.getByLabel('Amount').fill('$1,249.50');
    await dialog.getByLabel('Who bought').selectOption('led_000001');
    await dialog.getByRole('checkbox').check();
    await dialog.getByRole('button', { name: 'Record sale' }).click();
    await until(() => mock.state.conversions.length === before + 1);
    expect(mock.state.conversions.at(-1)).toMatchObject({ campaignId: CAMPAIGN, amount: 1249.5, currency: 'USD', leadId: 'led_000001' });
    await until(() => byId(mock.state.leads, 'led_000001').status === 'won');
    await dialog.waitFor({ state: 'hidden' });
  });

  it('filters leads, edits one in the phone sheet and shows new leads live', async () => {
    await open(PHONE);
    await page.goto('/results/leads');
    await page.getByText('7 leads, newest first').waitFor();
    const filters = page.getByRole('radiogroup', { name: 'Show leads' });
    await filters.getByRole('radio', { name: /Won/ }).click();
    await page.getByText('2 leads · won').waitFor();
    expect(page.url()).toContain('status=won');
    await filters.getByRole('radio', { name: /All/ }).click();

    await page.getByRole('button', { name: /Maya R\./ }).click();
    const sheet = page.getByRole('dialog', { name: 'Lead' });
    await sheet.getByText('Two 4×8 ft raised beds').waitFor();
    await sheet.getByRole('radiogroup', { name: 'Lead status' }).getByRole('radio', { name: 'Contacted' }).click();
    await until(() => byId(mock.state.leads, 'led_000001').status === 'contacted');

    await sheet.getByLabel('Deal value').fill('120');
    await sheet.getByLabel('Notes').fill('Asked about <b>bulk</b> pricing');
    await sheet.getByRole('button', { name: 'Save notes and value' }).click();
    await until(() => byId(mock.state.leads, 'led_000001').notes === 'Asked about <b>bulk</b> pricing');
    expect(byId(mock.state.leads, 'led_000001').value).toBe(120);

    // The phone back gesture closes the sheet.
    await page.goBack();
    await sheet.waitFor({ state: 'hidden' });
    expect(page.url()).not.toContain('lead=');

    // A lead arriving while the inbox is open shows up at the top without a reload; its fields render as text.
    const now = new Date().toISOString();
    const lead = {
      id: 'led_live0001',
      campaignId: CAMPAIGN,
      name: '<img src=x onerror=alert(1)>Live Visitor',
      email: 'live@example.com',
      phone: '',
      message: 'Just found the planner',
      source: 'sprout-planner',
      status: 'new',
      value: null,
      notes: '',
      data: { page: 'sprout-planner' },
      createdAt: now,
      updatedAt: now,
    };
    mock.state.leads.unshift(lead);
    await mockPost('/__mock/emit', { type: 'lead.created', title: 'New lead', campaignId: CAMPAIGN, data: { lead } });
    await page.getByText('<img src=x onerror=alert(1)>Live Visitor').waitFor();
    await page.getByText('8 leads, newest first').waitFor();
    expect(await page.locator('img[src="x"]').count()).toBe(0);
  });

  it('previews a page in a sandbox, edits its HTML and publishes a draft', async () => {
    await open(DESKTOP);
    await page.goto('/results/pages');
    const views = byId(mock.state.pages, 'pag_planner01').views;
    const leads = mock.state.leads.length;
    const published = page.locator('section', { hasText: 'Sprout Planner: sow at the right time' }).first();
    await published.getByRole('button', { name: 'Preview' }).click();
    const frame = page.locator('iframe').first();
    await frame.waitFor();
    // The page as served, through a signed preview address: scripts and the form work, nothing is counted.
    expect(await frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(await frame.getAttribute('src')).toMatch(/^\/p\/sprout-planner\?preview=[0-9a-z]+\.[A-Za-z0-9]+$/);
    const inside = page.frameLocator('iframe').first();
    await inside.getByRole('heading', { name: /Sprout Planner/ }).waitFor();
    await page.getByText('Your preview is not counted as a visit').waitFor();
    await inside.getByPlaceholder('you@example.com').fill('owner@example.com');
    await inside.getByRole('button', { name: 'Send me the calendar' }).click();
    // The preview lead route answers with the thank-you view of the preview, and stores nothing.
    await until(() => page.frames().some((f) => /\/p\/sprout-planner\?preview=.+&thanks=1$/.test(f.url())));
    expect(byId(mock.state.pages, 'pag_planner01').views).toBe(views);
    expect(mock.state.leads.length).toBe(leads);
    // Keys typed into the page stay in its frame, so close with the button.
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    await frame.waitFor({ state: 'detached' });

    await published.getByRole('button', { name: 'Edit HTML' }).click();
    const editor = page.getByRole('dialog').filter({ hasText: 'of 400 KB' });
    await editor.getByLabel('Title').fill('Sprout Planner: plan your sowing');
    await editor.getByRole('button', { name: 'Save page' }).click();
    await until(() => mock.state.pages.some((p) => p.title === 'Sprout Planner: plan your sowing'));
    await editor.getByRole('heading', { name: 'Edit: Sprout Planner: plan your sowing' }).waitFor();
    await editor.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('heading', { name: 'Sprout Planner: plan your sowing', exact: true }).waitFor();

    const draft = page.locator('section', { hasText: 'Spring sowing calendar (free)' }).first();
    const draftId = mock.state.pages.find((p) => p.title === 'Spring sowing calendar (free)').id;
    await draft.getByRole('button', { name: 'Preview' }).click();
    const draftFrame = page.locator('iframe').first();
    await draftFrame.waitFor();
    // Drafts are not public, but the preview address shows them as they will look.
    expect(await draftFrame.getAttribute('src')).toMatch(/^\/p\/spring-sowing-calendar\?preview=/);
    await page.frameLocator('iframe').first().getByRole('heading', { name: 'Spring sowing calendar (free)' }).waitFor();
    expect((await fetch(`${mock.url}/p/spring-sowing-calendar`)).status).toBe(404);
    expect(byId(mock.state.pages, draftId).views).toBe(0);
    await page.keyboard.press('Escape');
    await draftFrame.waitFor({ state: 'detached' });

    await draft.getByRole('button', { name: 'Publish' }).click();
    await until(() => byId(mock.state.pages, draftId).status === 'published');
    await draft.getByRole('button', { name: 'Unpublish' }).waitFor();
  });

  it('creates a tracked link to a landing page or a web address', async () => {
    await open(PHONE);
    await page.goto('/results/links');
    await page.getByText(/4 links · 333 clicks in total/).waitFor();
    await page.getByRole('button', { name: 'New link' }).click();
    const sheet = page.getByRole('dialog', { name: 'New tracked link' });
    await sheet.getByLabel('What it is for').fill('March newsletter');
    await sheet.getByLabel('Where you will share it').fill('Newsletter');
    await sheet.getByText('Counted as “Newsletter”.').waitFor();
    // A landing page is the default destination; the draft is marked.
    await sheet.getByLabel('Landing page').selectOption({ label: 'Spring sowing calendar (free) (draft)' });
    await sheet.getByText('This page is a draft').waitFor();
    await sheet.getByLabel('Landing page').selectOption({ label: 'Sprout Planner: sow at the right time, every time' });
    await sheet.getByRole('button', { name: 'Create link' }).click();
    await sheet.waitFor({ state: 'detached' });
    const created = mock.state.links[0];
    expect(created).toMatchObject({ label: 'March newsletter', channel: 'newsletter', targetUrl: `${mock.url}/p/sprout-planner` });
    await page.getByText('March newsletter').waitFor();
    await page.getByText(/5 links/).waitFor();

    await page.getByRole('button', { name: 'New link' }).click();
    await sheet.getByRole('radio', { name: 'Web address' }).click();
    await sheet.getByLabel('Web address').fill('not a web address');
    await sheet.getByRole('button', { name: 'Create link' }).click();
    await sheet.getByText('Enter a web address such as https://example.com/offer.').waitFor();
    // The server's guard answers too: a private address is refused with its reason.
    await sheet.getByLabel('Web address').fill('http://192.168.1.10/admin');
    await sheet.getByRole('button', { name: 'Create link' }).click();
    await page.getByText(/The link was not created: 192\.168\.1\.10 is a private address/).waitFor();
    await sheet.getByLabel('Web address').fill('sproutplanner.example/buy?ref=flyer');
    await sheet.getByLabel('Where you will share it').fill('Flyer');
    await sheet.getByRole('button', { name: 'Create link' }).click();
    await sheet.waitFor({ state: 'detached' });
    expect(mock.state.links[0]).toMatchObject({ targetUrl: 'https://sproutplanner.example/buy?ref=flyer', channel: 'flyer', label: '' });
  });

  it('shows revenue in the currency of the sales, and says when currencies are mixed', async () => {
    await open(DESKTOP);
    await page.goto('/results');
    const tile = page.getByRole('radio', { name: /Revenue/ });
    await tile.waitFor();
    expect(await tile.innerText()).toMatch(/\$\d/);
    const res = await fetch(`${mock.url}/hook/conversion/${CAMPAIGN}?key=whk_demo_7f3a9c`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 4000, currency: 'eur' }),
    });
    expect(await res.json()).toEqual({ ok: true });
    await page.reload();
    await tile.waitFor();
    await until(async () => /€4,000\.00/.test(await tile.innerText()));
    expect(await tile.innerText()).toMatch(/Also \$/);
    await tile.click();
    await page.getByText('sales in several currencies, added up as they are').waitFor();
  });

  it('copies and deletes a tracked link after confirming', async () => {
    await open(DESKTOP, 'ready', { permissions: ['clipboard-read', 'clipboard-write'] });
    await page.goto('/results/links');
    await page.getByText(/4 links · 333 clicks in total/).waitFor();
    await page.getByRole('button', { name: 'Copy short link rd-tomato' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/r\/rd-tomato$/);

    const before = mock.state.links.length;
    await page.getByRole('button', { name: 'Delete link Reddit: tomato timing answer' }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete this tracked link?' });
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    expect(mock.state.links.length).toBe(before);
    await page.getByRole('button', { name: 'Delete link Reddit: tomato timing answer' }).click();
    await confirm.getByRole('button', { name: 'Delete link' }).click();
    await until(() => mock.state.links.length === before - 1);
    await page.getByText(/3 links/).waitFor();
  });
});

describe('Work', () => {
  it('adds a task, retries a failed one and cancels another', async () => {
    await open(PHONE);
    await page.goto('/work');
    await page.getByRole('heading', { name: /Now · Working/ }).waitFor();

    await page.getByRole('button', { name: 'Add a task' }).click();
    const add = page.getByRole('dialog', { name: 'Add a task' });
    await add.getByRole('button', { name: 'Add task' }).click();
    await add.getByText('Give the task a title.').waitFor();
    await add.getByLabel('Title').fill('Reply to comments on the Reddit post');
    await add.getByRole('radio', { name: 'Urgent' }).click();
    await add.getByRole('button', { name: 'Add task' }).click();
    await until(() => mock.state.tasks.some((t) => t.title === 'Reply to comments on the Reddit post'));
    expect(mock.state.tasks.find((t) => t.title === 'Reply to comments on the Reddit post')).toMatchObject({ priority: 95, campaignId: CAMPAIGN });
    await add.waitFor({ state: 'hidden' });
    const next = page.locator('section', { has: page.getByRole('heading', { name: /^Next/ }) });
    // Urgent goes to the front of the line.
    await expect.poll(() => next.getByRole('listitem').first().textContent()).toContain('Reply to comments on the Reddit post');

    await page.getByRole('button', { name: /Share the launch post in a local gardening Facebook group/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Task' });
    await sheet.getByRole('button', { name: 'Try again' }).click();
    await until(() => byId(mock.state.tasks, 'tsk_fbgrp0008').status === 'todo');
    await sheet.getByRole('button', { name: 'Close' }).click();
    await sheet.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /Mention that printed copies ship in March/ }).click();
    await sheet.getByRole('button', { name: 'Cancel task' }).click();
    await page.getByRole('dialog', { name: 'Cancel this task?' }).getByRole('button', { name: 'Cancel task' }).click();
    await until(() => byId(mock.state.tasks, 'tsk_owner0009').status === 'cancelled');
  });

  it('lists runs and follows the current run’s steps live', async () => {
    await open(DESKTOP);
    await page.goto('/work/runs');
    await page.getByText(/6 runs, newest first/).waitFor();
    await page.getByRole('link', { name: /Share the launch post in a Facebook group/ }).click();
    // The text is in the run's error line and, once the log has loaded, in a step result too.
    await page.getByText('Posting requires admin approval').first().waitFor();
    await expect.poll(() => page.getByRole('list', { name: 'Steps' }).locator(':scope > li').count()).toBe(6);

    await page.goto('/work/runs/run_current01');
    const steps = page.getByRole('list', { name: 'Steps' });
    await steps.waitFor();
    const count = await steps.locator(':scope > li').count();
    expect(count).toBeGreaterThan(0);
    await mockPost('/__mock/emit', {
      type: 'step',
      title: 'Opened the next question',
      campaignId: CAMPAIGN,
      runId: 'run_current01',
      data: { runId: 'run_current01', index: count + 1, note: 'A live step from the e2e test', url: 'https://www.reddit.com/r/gardening/', actions: [{ tool: 'navigate', args: { url: 'https://www.reddit.com/r/gardening/' }, ok: true, result: 'Loaded' }] },
    });
    await steps.getByText('A live step from the e2e test').waitFor();
    expect(await steps.locator(':scope > li').count()).toBe(count + 1);
  });
});
