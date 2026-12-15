import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBrowserController } from '../server/browser/controller';
import { chordInsertsText } from '../server/browser/page-actions';
import type { BrowserController, PageElement, PageSnapshot } from '../server/browser/types';
import { createTestBase, type TestBase } from './helpers';
import { startFixtureServers, type FixtureServers } from './fixtures/browser/server';

/** Real Chromium: vault secrets stay out of what the model sees, are typed only on their own host, and card fields refuse every way of typing. */

const CHROMIUM = process.env.TEST_CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';

let t: TestBase;
let srv: FixtureServers;
let browser: BrowserController;

const find = (snap: PageSnapshot, pred: (e: PageElement) => boolean): PageElement => {
  const el = snap.elements.find(pred);
  if (!el) throw new Error(`element not found in:\n${snap.elementsText}`);
  return el;
};

async function open(pathname: string): Promise<PageSnapshot> {
  const res = await browser.navigate(`${srv.base}${pathname}`);
  expect(res.ok, res.message).toBe(true);
  return browser.observe({ screenshot: false });
}

beforeAll(async () => {
  srv = await startFixtureServers();
  t = await createTestBase({ chromiumPath: CHROMIUM, browserHeadless: true, browserCdpUrl: null });
  browser = createBrowserController({ config: t.config, repos: t.repos, box: t.box, settings: t.settings, bus: t.bus, allowHosts: () => ['127.0.0.1', 'localhost'] });
  await browser.ensureStarted();
});

afterAll(async () => {
  await browser?.stop();
  await srv?.close();
  await t?.close();
});

describe('vault secrets in the cloud browser', () => {
  it('a typed secret stays hidden after a show-password toggle: element list, page text, page reads and screenshot', async () => {
    const secret = 'Geheim-Passwort-42';
    const code = 'Zugang-7781-xyz';
    let snap = await open('/secret-login.html');
    const pw = find(snap, (e) => e.name === 'Passwort');
    expect(pw.sensitive).toBe('password');
    const codeField = find(snap, (e) => e.name === 'Zugangscode');
    expect(codeField.sensitive).toBe('password');

    expect((await browser.type({ index: pw.index, text: secret, secret: true, onlyHosts: ['127.0.0.1'] })).ok).toBe(true);
    expect((await browser.type({ index: codeField.index, text: code, secret: true, onlyHosts: ['127.0.0.1'] })).ok).toBe(true);
    expect((await browser.click({ index: find(snap, (e) => e.name === 'Anzeigen').index })).ok).toBe(true);
    expect((await browser.click({ index: find(snap, (e) => e.name === 'Code zeigen').index })).ok).toBe(true);

    snap = await browser.observe({ screenshot: true });
    // Both fields are now <input type=text>: one keeps its German label, the other has no password hint at all.
    expect(find(snap, (e) => e.name === 'Passwort').attrs.type).toBe('text');
    const shownCode = find(snap, (e) => e.name === 'Zugangscode');
    expect(shownCode.attrs.type).toBe('text');
    expect(shownCode.sensitive).toBe('password');
    expect(shownCode.attrs.value).toBeUndefined();
    const visible = JSON.stringify([snap.elements, snap.elementsText, snap.textExcerpt, snap.title, snap.notices]);
    expect(visible).not.toContain(secret);
    expect(visible).not.toContain(code);
    expect(snap.textExcerpt).toContain('Eingegeben: ••••');
    expect(snap.screenshot).toBeNull();
    expect(snap.notices.join(' ')).toMatch(/clear text/);
    const page = await browser.readPage();
    expect(page.text).not.toContain(code);

    // Hidden again: screenshots come back.
    await browser.click({ index: find(snap, (e) => e.name === 'Anzeigen').index });
    await browser.click({ index: find(snap, (e) => e.name === 'Code zeigen').index });
    snap = await browser.observe({ screenshot: true });
    expect(snap.screenshot).not.toBeNull();
  });

  it('types a credential only when the page and the field\'s own frame are on an allowed host', async () => {
    const snap = await open('/secret-frame.html');
    const framePass = find(snap, (e) => e.attrs.placeholder === 'Frame password');
    expect(framePass.sensitive).toBe('password');
    let res = await browser.type({ index: framePass.index, text: 'Owner-Pass-123!', secret: true, onlyHosts: ['127.0.0.1'] });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('embedded frame from localhost');
    res = await browser.type({ index: find(snap, (e) => e.attrs.placeholder === 'Frame email').index, text: 'owner@acme.test', onlyHosts: ['127.0.0.1'] });
    expect(res.ok).toBe(false);
    expect((await browser.readPage()).text).toContain('frame captured 0 chars');

    res = await browser.type({ index: find(snap, (e) => e.name === 'Password').index, text: 'Owner-Pass-123!', secret: true, onlyHosts: ['example.com'] });
    expect(res.ok).toBe(false);
    expect(res.message).toContain('not example.com');
    res = await browser.type({ text: 'Owner-Pass-123!', onlyHosts: ['127.0.0.1'] });
    expect(res.ok).toBe(false);

    res = await browser.type({ index: find(snap, (e) => e.name === 'Password').index, text: 'Owner-Pass-123!', secret: true, onlyHosts: ['127.0.0.1'] });
    expect(res.ok, res.message).toBe(true);
    const after = await browser.observe({ screenshot: false });
    expect(find(after, (e) => e.name === 'Password').attrs.filled).toBe('true');
  });
});

describe('payment-card fields refuse every way of typing', () => {
  it('label-only and translated card fields, typing into the focused field and key-by-key entry', async () => {
    let snap = await open('/checkout.html');
    const card = find(snap, (e) => e.name === 'Card number');
    const karte = find(snap, (e) => e.name === 'Kartennummer');
    expect(card.sensitive).toBe('payment');
    expect(karte.sensitive).toBe('payment');

    await browser.click({ index: card.index });
    let res = await browser.type({ text: '4111111111111111' });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/payment/i);

    await browser.click({ index: karte.index });
    for (const key of ['4', 'Digit2', 'Shift+4', 'Control+V', 'Numpad4']) {
      res = await browser.press(key);
      expect(res.ok, key).toBe(false);
      expect(res.message).toMatch(/payment-card/);
    }
    expect((await browser.press('Tab')).ok).toBe(true);

    snap = await browser.observe({ screenshot: false });
    expect(find(snap, (e) => e.name === 'Card number').attrs.filled).toBeUndefined();
    expect(find(snap, (e) => e.name === 'Kartennummer').attrs.filled).toBeUndefined();

    // An ordinary field still takes keys and typing.
    await browser.click({ index: find(snap, (e) => e.name === 'Note for the seller').index });
    expect((await browser.press('a')).ok).toBe(true);
    expect((await browser.type({ text: 'gift wrap', clear: false })).ok).toBe(true);
    snap = await browser.observe({ screenshot: false });
    expect(find(snap, (e) => e.name === 'Note for the seller').attrs.value).toBe('agift wrap');
  });

  it('knows which key chords insert text', () => {
    for (const k of ['4', 'a', 'Digit7', 'Numpad3', 'KeyQ', 'Shift+A', 'Control+V', 'Meta+v', 'ControlOrMeta+V', 'Shift+Insert', 'Space']) expect(chordInsertsText(k), k).toBe(true);
    for (const k of ['Enter', 'Tab', 'Shift+Tab', 'Escape', 'ArrowDown', 'Control+A', 'Backspace', 'PageDown', 'F5']) expect(chordInsertsText(k), k).toBe(false);
  });
});
