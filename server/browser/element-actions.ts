import type { ElementHandle } from 'playwright-core';
import type { ClickTarget, TypeOptions, UploadFile } from './types';
import { describeElement, resolveElement, shortError, snapshotStillValid, type ActEnv, type Outcome } from './act';
import { describePoint, evaluateIn, focusInfo } from './page-probes';
import { truncate } from '../util/misc';

const ACTION_TIMEOUT_MS = 2_500;

const PAYMENT_REFUSAL =
  'is a payment-card field. You never type card details yourself: ask the owner with ask_owner (kind "payment") ' +
  'to enter them through "take control" in the live browser.';

async function centreOf(handle: ElementHandle): Promise<{ x: number; y: number } | null> {
  await handle.scrollIntoViewIfNeeded({ timeout: 1_500 }).catch(() => undefined);
  const box = await handle.boundingBox().catch(() => null);
  return box ? { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) } : null;
}

const STALE = (index: number) =>
  `Element [${index}] is no longer on the page (it changed since the snapshot). Look at the page again and use the new indexes.`;

export async function clickAction(env: ActEnv, target: ClickTarget): Promise<Outcome> {
  const page = env.tab.page;
  const button = target.button ?? 'left';
  const clickCount = target.double ? 2 : 1;
  const verb = target.double ? 'Double-clicked' : button === 'right' ? 'Right-clicked' : 'Clicked';
  if (target.index === undefined) {
    const { x, y } = target;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      return { ok: false, message: 'Give either an element index or both x and y viewport coordinates.' };
    }
    if (x < 0 || y < 0 || x >= env.viewport.width || y >= env.viewport.height) {
      return { ok: false, message: `(${x},${y}) is outside the ${env.viewport.width}×${env.viewport.height} viewport. Scroll first, then click inside it.` };
    }
    const what = await evaluateIn(page.mainFrame(), describePoint, { x, y }).catch(() => 'the page');
    await page.mouse.click(x, y, { button, clickCount });
    return { ok: true, did: `${verb} at (${x},${y}) on ${what}`, point: { x, y } };
  }
  const resolved = await resolveElement(env, target.index);
  if (typeof resolved === 'string') return { ok: false, message: resolved };
  const { ref, handle } = resolved;
  const label = describeElement(ref.element);
  const snapPoint = { x: ref.element.x, y: ref.element.y };
  if (!handle) {
    if (!snapshotStillValid(env, ref)) return { ok: false, message: STALE(target.index) };
    await page.mouse.click(snapPoint.x, snapPoint.y, { button, clickCount });
    return { ok: true, did: `${verb} ${label} at its last known position`, point: snapPoint };
  }
  const point = (await centreOf(handle)) ?? snapPoint;
  try {
    if (target.double) await handle.dblclick({ button, timeout: ACTION_TIMEOUT_MS });
    else await handle.click({ button, timeout: ACTION_TIMEOUT_MS });
    return { ok: true, did: `${verb} ${label}`, point };
  } catch (err) {
    const fresh = (await centreOf(handle)) ?? point;
    if (fresh.x < 0 || fresh.y < 0 || fresh.x >= env.viewport.width || fresh.y >= env.viewport.height) {
      return { ok: false, message: `Could not click ${label}: ${shortError(err)}. Scroll it into view or try another element.`, point: fresh };
    }
    await page.mouse.click(fresh.x, fresh.y, { button, clickCount });
    return { ok: true, did: `${verb} ${label} at its position (a normal click did not go through: ${shortError(err)})`, point: fresh };
  }
}

export async function paymentFocused(env: ActEnv): Promise<boolean> {
  const info = await evaluateIn(env.tab.page.mainFrame(), focusInfo, null).catch(() => null);
  if (!info) return false;
  if (info.payment) return true;
  if (info.frameSrc) {
    // Focus sits inside an embedded frame: check the field there.
    const frame = env.tab.page.frames().find((f) => f.url() === info.frameSrc);
    if (/stripe|paypal|braintree|adyen|squareup|checkout\.com|recurly|chargebee|authorize\.net|worldpay|klarna|paddle|mollie|razorpay/i.test(info.frameSrc)) return true;
    const inner = frame ? await evaluateIn(frame, focusInfo, null).catch(() => null) : null;
    return !!inner?.payment;
  }
  return false;
}

const bareHost = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
};

/** "host" of a URL, or "host:port" when the allowed entry it is compared with names a port. */
const hostFor = (url: string, entry: string): string => {
  const host = bareHost(url);
  if (!entry.includes(':') || !host) return host;
  try {
    return `${host}:${new URL(url).port}`;
  } catch {
    return host;
  }
};

/** null when the page and the element's frame are both on one of `hosts`, else the refusal. */
function hostRefusal(env: ActEnv, frameUrl: string, hosts: string[], target: string): string | null {
  const allowed = hosts.map((h) => h.toLowerCase().replace(/^www\./, '')).filter(Boolean);
  const onAllowed = (url: string) => allowed.some((h) => hostFor(url, h) === h);
  const pageHost = bareHost(env.tab.page.url());
  const frameHost = bareHost(frameUrl);
  if (!onAllowed(env.tab.page.url())) return `Refused: the page is now on ${pageHost || 'no site'}, not ${allowed.join(' / ')}; nothing was typed.`;
  if (!onAllowed(frameUrl)) {
    return `Refused: ${target} sits in an embedded frame from ${frameHost || 'an unknown address'}, not ${allowed.join(' / ')}; nothing was typed.`;
  }
  return null;
}

export async function typeAction(env: ActEnv, opts: TypeOptions): Promise<Outcome> {
  const page = env.tab.page;
  const text = String(opts.text ?? '');
  const clear = opts.clear !== false;
  let target = 'the focused element';
  let point: { x: number; y: number } | undefined;
  if (opts.onlyHosts && opts.index === undefined) return { ok: false, message: 'Refused: this text may only be typed into a field given by its index.' };
  if (opts.index !== undefined) {
    const resolved = await resolveElement(env, opts.index);
    if (typeof resolved === 'string') return { ok: false, message: resolved };
    const { ref, handle } = resolved;
    target = describeElement(ref.element);
    if (ref.element.sensitive === 'payment' && !opts.allowPayment) return { ok: false, message: `${target} ${PAYMENT_REFUSAL}` };
    if (!handle) return { ok: false, message: STALE(opts.index) };
    const hostsOk = () => (opts.onlyHosts ? hostRefusal(env, ref.frameRef.frame.url(), opts.onlyHosts, target) : null);
    const refusedBefore = hostsOk();
    if (refusedBefore) return { ok: false, message: refusedBefore };
    point = (await centreOf(handle)) ?? { x: ref.element.x, y: ref.element.y };
    await handle.click({ timeout: ACTION_TIMEOUT_MS }).catch(() => handle.focus().catch(() => undefined));
    // Checked again right before typing: the click may have navigated the page or the frame.
    const refusedAfter = hostsOk();
    if (refusedAfter) return { ok: false, message: refusedAfter };
    let done = false;
    if (clear) {
      done = await handle
        .fill(text, { timeout: ACTION_TIMEOUT_MS })
        .then(() => true)
        .catch(() => false);
      if (!done) {
        await page.keyboard.press('ControlOrMeta+A').catch(() => undefined);
        await page.keyboard.press('Backspace').catch(() => undefined);
      }
    } else {
      await handle.press('End').catch(() => undefined);
    }
    if (!done) await page.keyboard.insertText(text);
  } else {
    const info = await evaluateIn(page.mainFrame(), focusInfo, null).catch(() => null);
    if (!info?.editable) return { ok: false, message: 'Nothing that accepts text has focus. Pass the index of the field to type into.' };
    if (!opts.allowPayment && (await paymentFocused(env))) return { ok: false, message: `The focused field ${PAYMENT_REFUSAL}` };
    if (clear) {
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.press('Backspace');
    }
    await page.keyboard.insertText(text);
  }
  let did = `Typed ${text.length} character${text.length === 1 ? '' : 's'} into ${target}`;
  if (opts.enter) {
    await page.keyboard.press('Enter');
    did += ' and pressed Enter';
  }
  return { ok: true, did, ...(point ? { point } : {}) };
}

export async function selectAction(env: ActEnv, index: number, option: string): Promise<Outcome> {
  const resolved = await resolveElement(env, index);
  if (typeof resolved === 'string') return { ok: false, message: resolved };
  const { ref, handle } = resolved;
  const label = describeElement(ref.element);
  if (!handle) return { ok: false, message: STALE(index) };
  if (ref.element.tag !== 'select') {
    return { ok: false, message: `${label} is not a native dropdown (<select>). Click it to open it, then click the option you want.` };
  }
  const options = await handle.evaluate((s) => Array.from((s as HTMLSelectElement).options).map((o) => ({ label: o.label.trim(), value: o.value })));
  const want = option.trim();
  const lower = want.toLowerCase();
  const match =
    options.find((o) => o.label === want) ??
    options.find((o) => o.value === want) ??
    options.find((o) => o.label.toLowerCase() === lower) ??
    (options.filter((o) => o.label.toLowerCase().includes(lower)).length === 1 ? options.find((o) => o.label.toLowerCase().includes(lower)) : undefined);
  if (!match) {
    const list = options.slice(0, 25).map((o) => `"${truncate(o.label, 40)}"`).join(', ');
    return { ok: false, message: `${label} has no option matching "${truncate(want, 60)}". Options: ${list}${options.length > 25 ? ', …' : ''}.` };
  }
  await handle.selectOption({ value: match.value }, { timeout: ACTION_TIMEOUT_MS });
  return { ok: true, did: `Selected "${truncate(match.label, 60)}" in ${label}`, point: { x: ref.element.x, y: ref.element.y } };
}

export async function hoverAction(env: ActEnv, index: number): Promise<Outcome> {
  const resolved = await resolveElement(env, index);
  if (typeof resolved === 'string') return { ok: false, message: resolved };
  const { ref, handle } = resolved;
  const label = describeElement(ref.element);
  if (!handle) {
    if (!snapshotStillValid(env, ref)) return { ok: false, message: STALE(index) };
    await env.tab.page.mouse.move(ref.element.x, ref.element.y);
    return { ok: true, did: `Moved the mouse over ${label}`, point: { x: ref.element.x, y: ref.element.y } };
  }
  const point = (await centreOf(handle)) ?? { x: ref.element.x, y: ref.element.y };
  try {
    await handle.hover({ timeout: ACTION_TIMEOUT_MS });
  } catch {
    await env.tab.page.mouse.move(point.x, point.y);
  }
  return { ok: true, did: `Moved the mouse over ${label}`, point };
}

export async function uploadAction(env: ActEnv, index: number, file: UploadFile): Promise<Outcome> {
  const resolved = await resolveElement(env, index);
  if (typeof resolved === 'string') return { ok: false, message: resolved };
  const { ref, handle } = resolved;
  const label = describeElement(ref.element);
  if (!handle) return { ok: false, message: STALE(index) };
  const payload = { name: file.name, mimeType: file.mime || 'application/octet-stream', buffer: file.data };
  const inputHandle = await handle.evaluateHandle((node) => {
    const e = node as Element;
    if (e instanceof HTMLInputElement && e.type === 'file') return e;
    const inner = e.querySelector('input[type=file]');
    if (inner) return inner;
    const control = e instanceof HTMLLabelElement ? e.control : null;
    return control instanceof HTMLInputElement && control.type === 'file' ? control : null;
  });
  const input = inputHandle.asElement();
  const point = { x: ref.element.x, y: ref.element.y };
  if (input) {
    await input.setInputFiles(payload, { timeout: ACTION_TIMEOUT_MS });
    return { ok: true, did: `Attached "${file.name}" to ${label}`, point };
  }
  try {
    const [chooser] = await Promise.all([
      env.tab.page.waitForEvent('filechooser', { timeout: 5_000 }),
      handle.click({ timeout: ACTION_TIMEOUT_MS }),
    ]);
    await chooser.setFiles(payload, { timeout: ACTION_TIMEOUT_MS });
    return { ok: true, did: `Clicked ${label} and chose "${file.name}" in the file picker`, point };
  } catch (err) {
    return { ok: false, message: `${label} did not open a file picker (${shortError(err)}). Use the index of the file input or of its "upload" button.` };
  }
}
