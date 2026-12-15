import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserStatus } from '../shared/types';
import { createBrowserController } from '../server/browser/controller';
import type { BrowserController, PageElement, PageSnapshot } from '../server/browser/types';
import { createTestBase, type TestBase } from './helpers';
import { jpegSize, startFixtureServers, until, type FixtureServers } from './fixtures/browser/server';

const CHROMIUM = process.env.TEST_CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';

let t: TestBase;
let srv: FixtureServers;
let browser: BrowserController;

const find = (snap: PageSnapshot, pred: (e: PageElement) => boolean): PageElement => {
  const el = snap.elements.find(pred);
  if (!el) throw new Error(`element not found in:\n${snap.elementsText}`);
  return el;
};
const byName = (snap: PageSnapshot, name: string) => find(snap, (e) => e.name === name);

async function open(pathname: string): Promise<PageSnapshot> {
  const res = await browser.navigate(`${srv.base}${pathname}`);
  expect(res.ok, res.message).toBe(true);
  return browser.observe();
}

beforeAll(async () => {
  srv = await startFixtureServers();
  t = await createTestBase({ chromiumPath: CHROMIUM, browserHeadless: true, browserCdpUrl: null });
  browser = createBrowserController({
    config: t.config,
    repos: t.repos,
    box: t.box,
    settings: t.settings,
    bus: t.bus,
    allowHosts: () => ['127.0.0.1', 'localhost'],
  });
  await browser.ensureStarted();
});

afterAll(async () => {
  await browser?.stop();
  await srv?.close();
  await t?.close();
});

describe('cloud browser', () => {
  it('starts once for concurrent callers and reports its status', async () => {
    await Promise.all([browser.ensureStarted(), browser.ensureStarted()]);
    const status = browser.status();
    expect(status.running).toBe(true);
    expect(status.mode).toBe('local');
    expect(status.viewport).toEqual({ width: 1280, height: 800 });
    expect(status.lastError).toBeNull();
    expect(status.tabs).toHaveLength(1);
  });

  it('observes interactive elements, including an iframe and a shadow root', async () => {
    const started = Date.now();
    const snap = await open('/widgets.html');
    const took = Date.now() - started;
    expect(snap.title).toBe('Widget Lab');
    expect(snap.tabId).toMatch(/^tab\d+$/);
    const names = snap.elements.map((e) => e.name);
    expect(names).toContain('Say hello');
    expect(names).toContain('Close panel'); // aria-label wins over text
    expect(names).toContain('Shadow button');
    expect(names).toContain('Frame button');
    expect(names).toContain('Clickable div');
    expect(names).toContain('Far away link');
    expect(names).not.toContain('Hidden button');
    expect(names).not.toContain('Covered button');
    // Only the outermost pointer element is listed.
    expect(snap.elements.filter((e) => e.name.includes('Pointer card'))).toHaveLength(1);
    expect(snap.elements.some((e) => e.name === 'inner text')).toBe(false);
    const frameInput = find(snap, (e) => e.attrs.placeholder === 'Frame input');
    expect(frameInput.inViewport).toBe(true);
    const frameButton = byName(snap, 'Frame button');
    expect(frameButton.y).toBeGreaterThan(byName(snap, 'Say hello').y);
    const far = byName(snap, 'Far away link');
    expect(far.inViewport).toBe(false);
    expect(snap.elementsText).toContain('--- below the fold ---');
    const [visiblePart, belowPart] = snap.elementsText.split('--- below the fold ---');
    expect(visiblePart).toMatch(/\[\d+\] button "Say hello" \(\d+,\d+\)/);
    expect(belowPart).toMatch(/\[\d+\] a "Far away link" href="[^"]+next\.html"$/m);
    expect(snap.elements.find((e) => e.attrs.type === 'file')).toBeTruthy();
    expect(snap.textExcerpt).toContain('Widget Lab');
    expect(snap.flags).toContain('cookie-banner');
    expect(snap.flags).toContain('payment-form');
    expect(snap.screenshot?.mime).toBe('image/jpeg');
    expect(jpegSize(Buffer.from(snap.screenshot!.data, 'base64'))).toEqual({ width: 1280, height: 800 });
    expect(took).toBeLessThan(3_000);
    const again = Date.now();
    await browser.observe({ screenshot: false });
    expect(Date.now() - again).toBeLessThan(1_000);
  });

  it('caps the element list and reports what it left out', async () => {
    const snap = await browser.observe({ maxElements: 5, screenshot: false });
    expect(snap.elements).toHaveLength(5);
    expect(snap.omittedElements).toBeGreaterThan(0);
    expect(snap.elements.every((e) => e.inViewport)).toBe(true);
    expect(snap.screenshot).toBeNull();
  });

  it('clicks by index into a shadow root and an iframe, and by coordinates', async () => {
    let snap = await open('/widgets.html');
    let res = await browser.click({ index: byName(snap, 'Shadow button').index });
    expect(res.ok, res.message).toBe(true);
    expect(res.point).toBeDefined();
    expect((await browser.readPage()).text).toContain('shadow clicked');

    res = await browser.click({ index: byName(snap, 'Frame button').index });
    expect(res.ok, res.message).toBe(true);
    snap = await browser.observe({ screenshot: false });
    expect(snap.elements.some((e) => e.name === 'Frame clicked')).toBe(true);

    const hello = byName(snap, 'Say hello');
    res = await browser.click({ x: hello.x, y: hello.y });
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain('Say hello');
    expect((await browser.readPage()).text).toContain('hello clicked');

    res = await browser.click({ index: 9999 });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/no element \[9999\]/i);
  });

  it('click navigates and the message says where to', async () => {
    const snap = await open('/widgets.html');
    const res = await browser.click({ index: byName(snap, 'Go to next page').index });
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain('navigated to');
    expect(res.message).toContain('/next.html');
    expect(browser.status().url).toContain('/next.html');
    const back = await browser.back();
    expect(back.ok, back.message).toBe(true);
    expect(browser.status().url).toContain('/widgets.html');
  });

  it('types, selects and submits a form with Enter; the password stays masked', async () => {
    let snap = await open('/form.html');
    const email = find(snap, (e) => e.attrs.type === 'email');
    expect(email.name).toBe('Email');
    expect(snap.elementsText).toContain('input type=email "Email" placeholder="you@example.com" value=""');
    const password = find(snap, (e) => e.attrs.type === 'password');
    expect(password.sensitive).toBe('password');
    expect(snap.flags).toContain('login-form');

    let res = await browser.type({ index: email.index, text: 'ada@example.com' });
    expect(res.ok, res.message).toBe(true);
    res = await browser.type({ index: password.index, text: 'hunter2-very-secret' });
    expect(res.ok, res.message).toBe(true);
    expect(res.message).not.toContain('hunter2');
    const country = find(snap, (e) => e.tag === 'select');
    expect(country.attrs.options).toContain('Canada');
    res = await browser.select(country.index, 'france');
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain('France');
    res = await browser.select(country.index, 'Atlantis');
    expect(res.ok).toBe(false);
    expect(res.message).toContain('Canada');
    const message = find(snap, (e) => e.tag === 'textarea');
    await browser.type({ index: message.index, text: 'Hello' });
    await browser.type({ index: message.index, text: ' there', clear: false });
    const agree = find(snap, (e) => e.attrs.type === 'checkbox');
    expect(agree.attrs.checked).toBe('false');
    await browser.click({ index: agree.index });

    snap = await browser.observe();
    expect(snap.elementsText).not.toContain('hunter2');
    expect(JSON.stringify(snap.elements)).not.toContain('hunter2');
    expect(find(snap, (e) => e.attrs.type === 'password').attrs.filled).toBe('true');
    expect(find(snap, (e) => e.attrs.type === 'email').attrs.value).toBe('ada@example.com');
    expect(find(snap, (e) => e.tag === 'select').attrs.value).toBe('France');
    expect(find(snap, (e) => e.attrs.type === 'checkbox').attrs.checked).toBe('true');

    res = await browser.type({ index: find(snap, (e) => e.attrs.type === 'email').index, text: 'ada@example.com', enter: true });
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain('/echo');
    const page = await browser.readPage();
    expect(page.text).toContain('email=ada@example.com country=fr message=Hello there agree=yes password-length=19');
  });

  it('refuses to type into payment fields unless allowed', async () => {
    const snap = await open('/widgets.html');
    const card = find(snap, (e) => e.attrs.placeholder === 'Card number');
    expect(card.sensitive).toBe('payment');
    expect(snap.elementsText).toContain('[payment field]');
    const res = await browser.type({ index: card.index, text: '4242424242424242' });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/payment/i);
    expect(res.message).toContain('ask_owner');
    expect(res.message).not.toContain('4242');
    const nick = find(snap, (e) => e.attrs.placeholder === 'Nickname');
    expect((await browser.type({ index: nick.index, text: 'ok' })).ok).toBe(true);
    const allowed = await browser.type({ index: card.index, text: '4242', allowPayment: true });
    expect(allowed.ok, allowed.message).toBe(true);
  });

  it('a popup becomes the active tab with a notice; tabs can be switched and closed', async () => {
    const snap = await open('/widgets.html');
    const res = await browser.click({ index: byName(snap, 'Open popup').index });
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toMatch(/active tab is now tab\d+/);
    const after = await browser.observe({ screenshot: false });
    expect(after.title).toBe('Popup Page');
    expect(after.notices.join(' ')).toMatch(/new tab opened/i);
    expect(after.tabs.filter((t) => t.active)).toHaveLength(1);
    const original = after.tabs.find((t) => !t.active && t.url.includes('widgets'));
    expect(original).toBeTruthy();
    const sw = await browser.switchTab(original!.id);
    expect(sw.ok, sw.message).toBe(true);
    expect(browser.status().url).toContain('widgets');
    const closed = await browser.closeTab(after.tabId);
    expect(closed.ok, closed.message).toBe(true);
    expect((await browser.listTabs()).some((t) => t.id === after.tabId)).toBe(false);
    expect((await browser.switchTab('tab999')).ok).toBe(false);
  });

  it('accepts JS dialogs and reports them', async () => {
    const snap = await open('/widgets.html');
    const res = await browser.click({ index: byName(snap, 'Confirm it').index });
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain('A confirm dialog said "Are you sure?"');
    const after = await browser.observe({ screenshot: false });
    expect(after.notices.join(' ')).toContain('Are you sure?');
    expect(after.textExcerpt).toContain('confirmed');
  });

  it('uploads to a file input and through a file chooser', async () => {
    const snap = await open('/widgets.html');
    const input = find(snap, (e) => e.attrs.type === 'file');
    const file = { name: 'brief.txt', mime: 'text/plain', data: Buffer.from('hello world') };
    let res = await browser.upload(input.index, file);
    expect(res.ok, res.message).toBe(true);
    expect((await browser.readPage()).text).toContain('uploaded brief.txt 11');
    res = await browser.upload(byName(snap, 'Choose document').index, { ...file, name: 'deck.pdf' });
    expect(res.ok, res.message).toBe(true);
    expect((await browser.readPage()).text).toContain('chosen deck.pdf');
  });

  it('stores downloads as files', async () => {
    const snap = await open('/widgets.html');
    await browser.click({ index: byName(snap, 'Download report').index });
    expect(await until(async () => (await t.repos.files.list({ kind: 'download' })).length > 0)).toBe(true);
    const [file] = await t.repos.files.list({ kind: 'download' });
    expect(file?.name).toBe('report.csv');
    expect(file?.campaignId).toBeNull();
    const notices = (await browser.observe({ screenshot: false })).notices.join(' ');
    expect(notices).toContain(`Downloaded "report.csv"`);
    expect(notices).toContain(file!.id);
  });

  it('blocks private-network navigation, typed or through a redirect', async () => {
    let res = await browser.navigate(`${srv.privateBase}/secret`);
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/refused/i);
    res = await browser.navigate('http://10.1.2.3/admin');
    expect(res.ok).toBe(false);
    res = await browser.navigate('file:///etc/passwd');
    expect(res.ok).toBe(false);

    await t.settings.update({ blockedDomains: ['blocked.example'] });
    res = await browser.navigate('https://shop.blocked.example/');
    expect(res.ok).toBe(false);
    expect(res.message).toContain('blocked');
    await t.settings.update({ blockedDomains: [] });

    const snap = await open('/widgets.html');
    res = await browser.click({ index: byName(snap, 'Partner portal').index });
    const after = await browser.observe({ screenshot: false });
    const read = await browser.readPage();
    expect(after.textExcerpt).not.toContain('SECRET');
    expect(read.text).not.toContain('SECRET');
    expect(after.notices.join(' ')).toMatch(/Blocked/);
    expect(after.url).not.toContain('127.0.0.2');
  });

  it('flags error pages, bot challenges and dialogs', async () => {
    const res = await browser.navigate(`${srv.base}/missing`);
    expect(res.ok, res.message).toBe(true);
    expect(res.message).toContain('HTTP 404');
    let snap = await browser.observe({ screenshot: false });
    expect(snap.flags).toContain('error-page');
    expect(snap.notices.join(' ')).toContain('404');
    await browser.navigate(`${srv.base}/challenge`);
    snap = await browser.observe({ screenshot: false });
    expect(snap.flags).toContain('captcha');
    await browser.navigate(`${srv.base}/modal`);
    snap = await browser.observe({ screenshot: false });
    expect(snap.flags).toContain('dialog-open');
    expect(snap.flags).not.toContain('error-page');
    expect(snap.textExcerpt.split('\n')[0]).toContain('Subscribe to our newsletter');
  });

  it('reads the whole page, including embedded frames, in pages of text', async () => {
    await open('/widgets.html');
    const all = await browser.readPage();
    expect(all.title).toBe('Widget Lab');
    expect(all.text).toContain('Far away link');
    expect(all.text).toContain('Frame says hi');
    const part = await browser.readPage({ offset: 10, maxChars: 200 });
    expect(part.text).toHaveLength(200);
    expect(part.totalChars).toBe(all.totalChars);
    expect(all.text.slice(10, 210)).toBe(part.text);
  });

  it('applies a new viewport size from the settings', async () => {
    await t.settings.update({ browser: { width: 1024, height: 700 } });
    expect(await until(() => browser.status().viewport.width === 1024)).toBe(true);
    const shot = await browser.screenshot();
    expect(jpegSize(shot.data)).toEqual({ width: 1024, height: 700 });
    await t.settings.update({ browser: { width: 1280, height: 800 } });
    expect(await until(() => browser.status().viewport.width === 1280)).toBe(true);
    const snap = await browser.observe();
    expect(jpegSize(Buffer.from(snap.screenshot!.data, 'base64'))).toEqual({ width: 1280, height: 800 });
  });

  it('human control pauses the agent; viewer input drives the page', async () => {
    const snap = await open('/widgets.html');
    const hello = byName(snap, 'Say hello');
    const statuses: BrowserStatus[] = [];
    const off = browser.onStatus((s) => statuses.push(s));
    browser.setControl('human');
    expect(browser.control()).toBe('human');
    expect(await until(() => statuses.at(-1)?.control === 'human')).toBe(true);
    let resumed = false;
    const turn = browser.waitForAgentTurn().then(() => {
      resumed = true;
    });
    const refused = await browser.click({ index: hello.index });
    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(/owner has taken control/i);

    await browser.handleViewerMessage({ type: 'mouse', action: 'click', x: hello.x, y: hello.y });
    expect((await browser.readPage()).text).toContain('hello clicked');
    const nick = find(snap, (e) => e.attrs.placeholder === 'Nickname');
    await browser.handleViewerMessage({ type: 'mouse', action: 'click', x: nick.x, y: nick.y });
    await browser.handleViewerMessage({ type: 'text', text: 'Hi' });
    await browser.handleViewerMessage({ type: 'key', action: 'press', key: '!' });
    await browser.handleViewerMessage({ type: 'nav', action: 'goto', url: `${srv.privateBase}/secret` });
    expect(browser.status().url).toContain('/widgets.html');
    expect(resumed).toBe(false);

    const aborted = new AbortController();
    const abortable = browser.waitForAgentTurn(aborted.signal);
    aborted.abort();
    await expect(abortable).rejects.toThrow();

    await browser.handleViewerMessage({ type: 'control', control: 'agent' });
    await turn;
    expect(resumed).toBe(true);
    const after = await browser.observe({ screenshot: false });
    expect(after.notices).toContain('The owner used the browser; re-read the page.');
    expect(find(after, (e) => e.attrs.placeholder === 'Nickname').attrs.value).toBe('Hi!');
    expect(await until(() => statuses.at(-1)?.control === 'agent')).toBe(true);
    off();

    // Input from a viewer is ignored while the agent drives.
    await browser.handleViewerMessage({ type: 'text', text: 'ignored' });
    expect(find(await browser.observe({ screenshot: false }), (e) => e.attrs.placeholder === 'Nickname').attrs.value).toBe('Hi!');
  });

  it('streams JPEG frames to live viewers', async () => {
    await open('/widgets.html');
    const frames: Buffer[] = [];
    const statuses: BrowserStatus[] = [];
    const detach = browser.addViewer({ onFrame: (f) => frames.push(f), onStatus: (s) => statuses.push(s) });
    expect(await until(() => frames.length > 0)).toBe(true);
    expect(statuses[0]?.viewers).toBe(1);
    await browser.handleViewerMessage({ type: 'quality', quality: 40 });
    const before = frames.length;
    await browser.navigate(`${srv.base}/next.html`);
    await browser.handleViewerMessage({ type: 'refresh' });
    expect(await until(() => frames.length > before)).toBe(true);
    const last = frames.at(-1)!;
    expect(last[0]).toBe(0xff);
    expect(last[1]).toBe(0xd8);
    expect(jpegSize(last)).toEqual({ width: 1280, height: 800 });
    detach();
    expect(browser.status().viewers).toBe(0);
  });

  it('backs up the login state, restores it into a wiped profile, and clears it', async () => {
    await browser.navigate(`${srv.base}/set-cookie`);
    await browser.navigate(`${srv.base}/storage.html?set=kept-value`);
    await browser.saveState();
    const blob = await t.repos.blobs.get('browser-state');
    expect(blob).not.toBeNull();
    expect(blob!.toString('utf8')).not.toContain('abc123');
    expect(browser.status().stateSavedAt).not.toBeNull();

    await browser.stop();
    expect(browser.status().running).toBe(false);
    const profile = path.join(t.config.dataDir, 'browser-profile');
    rmSync(profile, { recursive: true, force: true });
    await browser.ensureStarted();
    expect(existsSync(profile)).toBe(true);
    await browser.navigate(`${srv.base}/show-cookie`);
    expect((await browser.readPage()).text).toContain('rm_test=abc123');
    await browser.navigate(`${srv.base}/storage.html`);
    expect((await browser.readPage()).text).toContain('local=kept-value');

    await browser.clearState();
    expect(browser.status().running).toBe(true);
    expect(browser.status().stateSavedAt).toBeNull();
    expect(await t.repos.blobs.get('browser-state')).toBeNull();
    await browser.navigate(`${srv.base}/show-cookie`);
    expect((await browser.readPage()).text).toContain('cookie=none');
  });
});
