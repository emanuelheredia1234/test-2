// End-to-end tests of the built dashboard in Chromium against the mock backend: the live view (frames, coordinate
// mapping, mouse/keyboard/wheel, touch tap/drag, soft keyboard, reconnects), chat, Home "needs you" and sign-in.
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
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const VIEWPORT = { width: 1280, height: 800 };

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
  mock = await startMockServer({ webDir, tickMs: 0, frameMs: 60, startDelayMs: 100, chatDelays: { start: 150, reply: 500 } });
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
}

afterEach(async () => {
  await context?.close();
  context = null;
  expect(pageErrors).toEqual([]);
});

const api = async (p, init) => (await fetch(mock.url + p, init)).json();
const mockPost = (p, body) =>
  fetch(mock.url + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const remote = () => api('/__mock/browser');
const inputLog = () => api('/__mock/input');

async function until(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) {
      const last = JSON.stringify(await remote().catch(() => null));
      throw new Error(`Timed out waiting for ${String(check).replace(/\s+/g, ' ')}; remote browser: ${last}`);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}

const gone = (locator) => until(async () => (await locator.count()) === 0);
const isFocused = (locator) => locator.evaluate((el) => el === document.activeElement);

/** Waits until the live canvas has a decoded frame with real picture content on it. */
async function waitForFrame() {
  await page.waitForFunction(() => {
    const c = document.querySelector('canvas');
    if (!c || c.width < 300) return false;
    const data = c.getContext('2d').getImageData(0, 0, c.width, Math.min(c.height, 200)).data;
    const colours = new Set();
    for (let i = 0; i < data.length; i += 4 * 97) colours.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
    return colours.size > 4;
  });
}

/** Client (page) coordinates of a remote-viewport point, honouring object-fit: contain letterboxing. */
function clientPoint(vx, vy) {
  return page.evaluate(
    ([x, y, vw, vh]) => {
      const c = document.querySelector('canvas');
      const r = c.getBoundingClientRect();
      const s = Math.min(r.width / c.width, r.height / c.height);
      const w = c.width * s;
      const h = c.height * s;
      return { x: r.left + (r.width - w) / 2 + (x / vw) * w, y: r.top + (r.height - h) / 2 + (y / vh) * h };
    },
    [vx, vy, VIEWPORT.width, VIEWPORT.height],
  );
}

async function takeControl({ tap = false } = {}) {
  const button = page.getByRole('button', { name: 'Take control', exact: true });
  await (tap ? button.tap() : button.click());
  await page.getByText(/you.re driving/i).first().waitFor();
  await until(async () => (await remote()).control === 'human');
}

async function gotoRemote(url) {
  const address = page.getByRole('textbox', { name: 'Address' });
  await address.fill(url);
  await address.press('Enter');
  await until(async () => (await remote()).url?.includes(new URL(`https://${url}`).host));
}

describe('Live view on a desktop', () => {
  it('draws frames, maps clicks to viewport coordinates and forwards keys and the wheel', async () => {
    await open(DESKTOP);
    await page.goto('/live');
    await waitForFrame();
    expect(await page.evaluate(() => document.querySelector('canvas').width)).toBe(1280);

    // Watching only: input is not forwarded at all.
    const p0 = await clientPoint(640, 400);
    await page.mouse.click(p0.x, p0.y);
    expect((await inputLog()).some((l) => l.msg.type === 'mouse')).toBe(false);

    await takeControl();
    await gotoRemote('sproutplanner.example');
    await fetch(`${mock.url}/__mock/input`, { method: 'DELETE' });

    // The demo page has an e-mail field at (64,372) 340×50 in viewport px.
    const field = await clientPoint(120, 395);
    await page.mouse.click(field.x, field.y);
    await until(async () => (await remote()).focus === 'email');
    const click = (await inputLog()).find((l) => l.msg.type === 'mouse' && l.msg.action === 'click');
    expect(Math.abs(click.msg.x - 120)).toBeLessThanOrEqual(2);
    expect(Math.abs(click.msg.y - 395)).toBeLessThanOrEqual(2);
    expect(click.control).toBe('human');

    await page.keyboard.type('hi@example.com');
    await page.keyboard.press('Backspace');
    await until(async () => (await remote()).values?.email === 'hi@example.co');
    const keys = (await inputLog()).filter((l) => l.msg.type === 'key');
    expect(keys.some((l) => l.msg.key === '@' && l.msg.action === 'down')).toBe(true);
    expect(keys.some((l) => l.msg.key === 'Backspace' && l.msg.action === 'up')).toBe(true);

    const centre = await clientPoint(640, 400);
    await page.mouse.move(centre.x, centre.y);
    await page.mouse.wheel(0, 240);
    await until(async () => (await remote()).scrollY === 240);
    const wheel = (await inputLog()).filter((l) => l.msg.type === 'wheel');
    expect(wheel.reduce((sum, l) => sum + l.msg.deltaY, 0)).toBe(240);
    // The dashboard itself must not scroll while the wheel drives the remote page.
    expect(await page.evaluate(() => window.scrollY)).toBe(0);

    await page.getByRole('button', { name: 'Hand back to the agent' }).click();
    await until(async () => (await remote()).control === 'agent');
    await gone(page.getByText(/you.re driving/i));
  });

  it('shows the agent cursor and the current step from live events', async () => {
    await open(DESKTOP);
    await page.goto('/live');
    await waitForFrame();
    await mockPost('/__mock/emit', { type: 'action', persist: false, data: { tool: 'click', label: 'Clicking Subscribe', x: 414, y: 372 } });
    const cursor = page.getByText('Clicking Subscribe');
    await cursor.waitFor();
    const box = await cursor.evaluate((el) => {
      const overlay = el.parentElement;
      return { left: parseFloat(overlay.style.left), top: parseFloat(overlay.style.top) };
    });
    expect(box.left).toBeCloseTo((414 / 1280) * 100, 1);
    expect(box.top).toBeCloseTo((372 / 800) * 100, 1);

    await mockPost('/__mock/emit', { type: 'step', title: 'Reading the newest comments', runId: 'run_current01', data: { index: 8 } });
    await page.getByText('Reading the newest comments').waitFor();
    await page.getByText('Step 9', { exact: false }).first().waitFor();
  });

  it('reconnects after the socket drops and resumes the stream', async () => {
    await open(DESKTOP);
    await page.goto('/live');
    await waitForFrame();
    const refreshes = async () => (await inputLog()).filter((l) => l.msg.type === 'refresh').length;
    const before = await refreshes();
    await mockPost('/__mock/drop', { target: 'ws' });
    await until(async () => (await refreshes()) > before);
    await until(async () => (await remote()).viewers === 1);
    // Frames flow again: the remote changes and the canvas follows.
    await takeControl();
    await gotoRemote('sproutplanner.example');
    await page.waitForFunction(() => {
      const c = document.querySelector('canvas');
      const [r, g, b] = c.getContext('2d').getImageData(c.width / 2, 60, 1, 1).data;
      return r + g + b > 600;
    });
  });

  it('disables the controls while the live connection is down and says why', async () => {
    await open(DESKTOP);
    await page.goto('/live');
    await waitForFrame();
    const take = page.getByRole('button', { name: 'Take control', exact: true });
    await until(async () => !(await take.isDisabled()));
    await mockPost('/__mock/patch', { wsDown: true });
    await mockPost('/__mock/drop', { target: 'ws' });
    await page.getByText('Reconnecting to the browser. Taking control, typing and navigation come back with the connection.').waitFor();
    expect(await take.isDisabled()).toBe(true);
    expect(await take.getAttribute('aria-describedby')).toBe('live-offline');
    expect(await page.getByRole('button', { name: /Take control and open/ }).isDisabled()).toBe(true);
    await take.click({ force: true, trial: false }).catch(() => undefined);
    expect((await remote()).control).toBe('agent');

    await mockPost('/__mock/patch', { wsDown: false });
    await page.getByRole('button', { name: 'Retry now' }).first().click();
    await until(async () => !(await take.isDisabled()));
    expect(await page.getByText(/Reconnecting to the browser\. Taking control/).count()).toBe(0);
    await takeControl();
    expect(await page.getByRole('button', { name: 'Back', exact: true }).isDisabled()).toBe(false);
    // Driving when the connection drops: navigation is off, handing back (plain HTTP) still works.
    await mockPost('/__mock/patch', { wsDown: true });
    await mockPost('/__mock/drop', { target: 'ws' });
    await until(async () => await page.getByRole('button', { name: 'Back', exact: true }).isDisabled());
    expect(await page.getByRole('textbox', { name: 'Address' }).getAttribute('readonly')).not.toBeNull();
    await page.getByRole('button', { name: 'Hand back to the agent' }).click();
    await until(async () => (await remote()).control === 'agent');
    await mockPost('/__mock/patch', { wsDown: false });
  });

  it('finishes a sign-in help request with "Done — continue"', async () => {
    await open(DESKTOP);
    await page.goto('/live');
    const banner = page.getByRole('region', { name: 'Needs you' });
    await banner.getByText('Sign in to Instagram').waitFor();
    await banner.getByRole('button', { name: /Take control and open/ }).click();
    await until(async () => (await remote()).url?.includes('instagram.com'));
    await banner.getByRole('button', { name: 'Done — continue' }).click();
    await until(async () => (await api('/api/help?status=open')).every((h) => h.id !== 'hlp_login0001'));
    await until(async () => (await remote()).control === 'agent');
    await gone(banner);
  });
});

describe('Live view on a phone', () => {
  it('taps to click, drags to scroll and types through the soft keyboard and special keys', async () => {
    await open(PHONE);
    await page.goto('/live');
    await waitForFrame();
    await takeControl({ tap: true });
    await gotoRemote('sproutplanner.example');
    await fetch(`${mock.url}/__mock/input`, { method: 'DELETE' });

    const field = await clientPoint(150, 395);
    await page.touchscreen.tap(field.x, field.y);
    await until(async () => (await remote()).focus === 'email');
    const tap = (await inputLog()).find((l) => l.msg.type === 'mouse');
    expect(tap.msg.action).toBe('click');
    // One CSS px on this screen is ~3.6 viewport px, so allow a few px of rounding.
    expect(Math.abs(tap.msg.x - 150)).toBeLessThanOrEqual(4);
    expect(Math.abs(tap.msg.y - 395)).toBeLessThanOrEqual(4);

    await page.getByRole('button', { name: 'Show keyboard' }).tap();
    expect(await isFocused(page.getByLabel('Type into the live browser'))).toBe(true);
    await page.keyboard.type('ab');
    await page.keyboard.press('Backspace');
    await until(async () => (await remote()).values?.email === 'a');
    const log = await inputLog();
    expect(log.filter((l) => l.msg.type === 'text').map((l) => l.msg.text).join('')).toBe('ab');
    expect(log.some((l) => l.msg.type === 'key' && l.msg.action === 'press' && l.msg.key === 'Backspace')).toBe(true);

    const toolbar = page.getByRole('toolbar', { name: 'Special keys' });
    await toolbar.getByRole('button', { name: 'Escape' }).tap();
    await until(async () => (await remote()).focus === null);
    // Special keys keep the soft keyboard open.
    expect(await isFocused(page.getByLabel('Type into the live browser'))).toBe(true);
    await page.getByRole('button', { name: 'Hide keyboard' }).tap();

    // One-finger drag upwards scrolls the remote page down, never clicks.
    await fetch(`${mock.url}/__mock/input`, { method: 'DELETE' });
    const start = await clientPoint(640, 600);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start.x, y: start.y }] });
    for (let i = 1; i <= 10; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x, y: start.y - i * 8 }] });
      await page.waitForTimeout(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await until(async () => (await remote()).scrollY > 150);
    const after = await inputLog();
    expect(after.some((l) => l.msg.type === 'mouse')).toBe(false);
    expect(after.filter((l) => l.msg.type === 'wheel').every((l) => l.msg.deltaY > 0)).toBe(true);
  });
});

describe('Chat', () => {
  it('renders agent markdown safely', async () => {
    await open(DESKTOP);
    await page.goto('/chat');
    await page.getByRole('log').waitFor();
    const content = [
      'Here is **the plan** for today.',
      '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script>',
      '[bad link](javascript:window.__pwned=3) and [good link](https://example.com/guide)',
      '<iframe src="https://example.com"></iframe><form action="https://example.com"><button>Go</button></form>',
    ].join('\n\n');
    await mockPost('/__mock/emit', {
      type: 'message',
      title: 'The agent replied in chat',
      campaignId: null,
      data: { message: { id: 'msg_xss001', campaignId: null, role: 'agent', content, createdAt: new Date().toISOString() } },
    });
    const log = page.getByRole('log');
    await log.locator('strong', { hasText: 'the plan' }).waitFor();
    expect(await log.locator('img, script, iframe, form, button[type="submit"]').count()).toBe(0);
    expect(await log.locator('a[href^="javascript"]').count()).toBe(0);
    const good = log.getByRole('link', { name: 'good link' });
    expect(await good.getAttribute('target')).toBe('_blank');
    expect(await good.getAttribute('rel')).toContain('noopener');
    expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  });

  it('sends optimistically, shows the reply, and lets a failed message be retried', async () => {
    await open(DESKTOP);
    await page.goto('/chat');
    const log = page.getByRole('log');
    await log.waitFor();
    const bubbles = log.locator('li');
    await until(async () => (await bubbles.count()) > 0);
    const initial = await bubbles.count();

    let fail = true;
    let delayMs = 0;
    await page.route('**/api/messages', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      if (fail) return route.abort();
      await new Promise((r) => setTimeout(r, delayMs));
      return route.continue();
    });

    const composer = page.getByLabel('Message to the agent');
    await composer.fill('Which channel works best?');
    await page.getByRole('button', { name: 'Send' }).click();
    await log.getByText('Not sent').waitFor();
    expect(await composer.inputValue()).toBe('');
    expect(await log.getByText('Which channel works best?').count()).toBe(1);

    fail = false;
    delayMs = 600;
    await log.getByRole('button', { name: 'Retry' }).click();
    await log.getByText('Sending…').waitFor();
    await gone(log.getByText('Not sent'));
    await gone(log.getByText('Sending…'));
    expect(await log.getByText('Which channel works best?').count()).toBe(1);
    // The mock agent answers in chat a moment later; the live event adds it without a reload.
    await until(async () => (await bubbles.count()) >= initial + 2);
    const saved = await api('/api/messages?limit=100');
    expect(saved.filter((m) => m.content === 'Which channel works best?')).toHaveLength(1);
  });
});

describe('Home', () => {
  it('reads naturally in every phase: the headline never repeats the phase label', async () => {
    await open(DESKTOP);
    await page.goto('/');
    const hero = page.locator('section[aria-labelledby="hero-phase"]');
    await hero.waitFor();
    const read = async () => {
      const label = (await hero.locator('#hero-phase').innerText()).split('·')[0].trim();
      const headline = await hero.locator('p').nth(1).innerText();
      return { label, headline };
    };
    const check = async (expectedLabel, patch) => {
      if (patch) await mockPost('/__mock/patch', patch);
      await until(async () => (await read()).label === expectedLabel);
      const { label, headline } = await read();
      expect(headline.toLowerCase().startsWith(label.toLowerCase()), `${label}: ${headline}`).toBe(false);
      expect(headline.toLowerCase(), label).not.toMatch(/^(working on|switched off|waiting for you|between tasks|starting)/);
      return headline;
    };
    // Working on a task: the headline is the task itself, so no separate "Task" row repeats it.
    const working = await check('Working');
    expect(working).toBe('Answer planning questions on r/gardening with a useful tip');
    expect(await hero.getByText('Task', { exact: true }).count()).toBe(0);
    expect(await check('Waiting for you', { control: 'human' })).toMatch(/^Paused while you control the browser/);
    expect(await check('Budget reached', { control: 'agent', spentToday: 99 })).toMatch(/^Today's model budget is used up/);
    expect(await check('Switched off', { spentToday: 1, enabled: false })).toBe('Turn the agent on to let it work.');
    await mockPost('/__mock/patch', { enabled: true });
  });


  it('answers a "needs you" card inline and opens Live from the thumbnail', async () => {
    await open(DESKTOP);
    await page.goto('/');
    await page.getByRole('heading', { name: 'Activity' }).waitFor();
    const card = page.locator('article', { hasText: 'Offer a 15% launch code?' });
    await card.getByRole('group', { name: 'Quick replies' }).getByRole('button', { name: 'Approve' }).click();
    await until(async () => (await api('/api/help?status=all')).find((h) => h.id === 'hlp_approve02')?.status === 'resolved');
    await gone(card);

    await page.getByRole('link', { name: /Open the live browser/ }).click();
    await page.waitForURL('**/live');
    await waitForFrame();
  });
});

describe('Sign-in', () => {
  it('returns to the sign-in screen when the session ends, and signs back in', async () => {
    await open(DESKTOP);
    await page.goto('/');
    await page.getByRole('heading', { name: 'Activity' }).waitFor();

    // The session is revoked elsewhere; the next stream reconnect finds out and shows the sign-in screen.
    await fetch(`${mock.url}/api/auth/logout`, { method: 'POST', headers: { 'X-Requested-With': 'rainmaker' } });
    await mockPost('/__mock/drop', { target: 'sse' });
    await page.getByRole('button', { name: 'Sign in' }).waitFor({ timeout: 10_000 });

    await page.getByLabel('Password', { exact: true }).fill('wrong-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByText('That password is not right.').waitFor();
    await page.getByLabel('Password', { exact: true }).fill('demo-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('heading', { name: 'Activity' }).waitFor();
  });

  it('asks to open a new tab when the dashboard is framed', async () => {
    await open(DESKTOP, 'login');
    await page.setContent(`<iframe src="${mock.url}/" title="app" style="width:600px;height:700px"></iframe>`);
    const frame = page.frameLocator('iframe');
    await frame.getByText('Open in a new tab to sign in').waitFor();
    expect(await frame.getByRole('link', { name: /Open in a new tab/ }).getAttribute('target')).toBe('_blank');
  });
});
