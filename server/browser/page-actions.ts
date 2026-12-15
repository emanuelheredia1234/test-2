import type { ScrollOptions } from './types';
import { resolveElement, describeElement, shortError, type ActEnv, type Outcome } from './act';
import { paymentFocused } from './element-actions';
import { evaluateIn, scrollPage } from './page-probes';
import { NAVIGATION_TIMEOUT_MS } from './settle';
import { clamp, truncate } from '../util/misc';
import { normalizeUrl } from '../util/net';

/** Open `url` in the active tab. `check` returns a refusal reason for URLs the agent may not open. */
export async function navigateAction(env: ActEnv, rawUrl: string, check: (url: string) => Promise<string | null>): Promise<Outcome> {
  const url = normalizeUrl(String(rawUrl ?? ''));
  if (!url) return { ok: false, message: `"${truncate(String(rawUrl), 100)}" is not a web address. Use a full URL such as https://example.com.` };
  const refusal = await check(url);
  if (refusal) return { ok: false, message: `Refused to open ${truncate(url, 150)}: ${refusal}.` };
  try {
    await env.tab.page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
    return { ok: true, did: `Opened ${truncate(url, 150)}`, target: url };
  } catch (err) {
    const reason = shortError(err);
    if (/ERR_BLOCKED_BY_CLIENT/.test(reason)) return { ok: false, message: `Refused: ${truncate(url, 150)} led to an address that may not be opened.` };
    if (/Timeout/i.test(reason)) return { ok: true, did: `Started opening ${truncate(url, 150)}; it is slow to load` };
    return { ok: false, message: `Could not load ${truncate(url, 150)}: ${reason}. Check the address, or search for the page instead.` };
  }
}

export async function historyAction(env: ActEnv, action: 'back' | 'forward' | 'reload'): Promise<Outcome> {
  const page = env.tab.page;
  const opts = { waitUntil: 'commit' as const, timeout: NAVIGATION_TIMEOUT_MS };
  if (action === 'reload') {
    await page.reload(opts);
    return { ok: true, did: 'Reloaded the page' };
  }
  const before = page.url();
  const res = action === 'back' ? await page.goBack(opts) : await page.goForward(opts);
  if (res === null && page.url() === before) return { ok: false, message: `There is no ${action === 'back' ? 'previous' : 'next'} page in this tab's history.` };
  return { ok: true, did: action === 'back' ? 'Went back' : 'Went forward' };
}

export async function scrollAction(env: ActEnv, opts: ScrollOptions): Promise<Outcome> {
  const amount = clamp(Number.isFinite(opts.amount) ? Number(opts.amount) : 0.8, 0.1, 10);
  const dir = opts.direction;
  if (!['up', 'down', 'left', 'right'].includes(dir)) return { ok: false, message: 'direction must be up, down, left or right.' };
  const dx = dir === 'left' ? -amount : dir === 'right' ? amount : 0;
  const dy = dir === 'up' ? -amount : dir === 'down' ? amount : 0;
  const page = env.tab.page;
  if (opts.index !== undefined) {
    const resolved = await resolveElement(env, opts.index);
    if (typeof resolved === 'string') return { ok: false, message: resolved };
    if (!resolved.handle) return { ok: false, message: `Element [${opts.index}] is no longer on the page. Look again.` };
    const moved = await resolved.handle.evaluate(
      (el, d) => {
        // Scroll the element itself, or the nearest ancestor that can scroll in that direction.
        for (let node: Element | null = el as Element; node; node = node.parentElement) {
          const beforeTop = node.scrollTop;
          const beforeLeft = node.scrollLeft;
          node.scrollBy({ left: d.dx * node.clientWidth, top: d.dy * node.clientHeight, behavior: 'instant' });
          if (node.scrollTop !== beforeTop || node.scrollLeft !== beforeLeft) return true;
        }
        return false;
      },
      { dx, dy },
    );
    const label = describeElement(resolved.ref.element);
    if (!moved) return { ok: false, message: `${label} cannot scroll ${dir} any further (it is not a scrollable area or is already at the end).` };
    return { ok: true, did: `Scrolled ${label} ${dir}`, point: { x: resolved.ref.element.x, y: resolved.ref.element.y } };
  }
  const r = await evaluateIn(page.mainFrame(), scrollPage, { dx, dy });
  if (r.after === r.before && r.afterX === r.beforeX) {
    // The document does not scroll (an inner container does): use the mouse wheel over the middle of the page.
    const { width, height } = env.viewport;
    await page.mouse.move(width / 2, height / 2);
    await page.mouse.wheel(dx * width, dy * height);
    return { ok: true, did: `Scrolled ${dir} with the mouse wheel (the page itself does not scroll)`, point: { x: Math.round(width / 2), y: Math.round(height / 2) } };
  }
  if (dy !== 0) {
    const pct = r.height > r.vh ? Math.round((Math.min(r.after + r.vh, r.height) / r.height) * 100) : 100;
    const end = r.after + r.vh >= r.height - 2 ? ' (the bottom of the page)' : r.after <= 0 ? ' (the top of the page)' : '';
    return { ok: true, did: `Scrolled ${dir}; now showing ${Math.round(r.after)}–${Math.round(r.after + r.vh)}px of ${Math.round(r.height)}px, ${pct}% seen${end}` };
  }
  return { ok: true, did: `Scrolled ${dir}` };
}

/** Whether a key chord puts text into the focused field: a printable key (optionally with Shift) or a paste. */
export function chordInsertsText(combo: string): boolean {
  const parts = combo.split('+').map((p) => p.trim());
  const key = parts.pop() ?? '';
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  if (key === '' && combo.endsWith('+')) return true; // "Shift++" types "+"
  const ctrl = mods.has('control') || mods.has('meta') || mods.has('controlormeta');
  if (ctrl && /^(v|keyv)$/i.test(key)) return true;
  if (mods.has('shift') && /^insert$/i.test(key)) return true;
  if ([...mods].some((m) => m !== 'shift')) return false;
  return key.length === 1 || /^(Digit\d|Numpad\d|Key[A-Z]|Numpad(Add|Subtract|Multiply|Divide|Decimal)|Space)$/i.test(key);
}

export async function pressAction(env: ActEnv, keys: string): Promise<Outcome> {
  const combo = String(keys ?? '').trim();
  if (!combo) return { ok: false, message: 'Give a key such as Enter, Escape, Tab, ArrowDown or Control+A.' };
  if (chordInsertsText(combo) && (await paymentFocused(env))) {
    return {
      ok: false,
      message: 'Refused: the focused field is a payment-card field. You never enter card details, key by key or otherwise; ask the owner with ask_owner (kind "payment") to enter them through "take control".',
    };
  }
  try {
    await env.tab.page.keyboard.press(combo);
  } catch (err) {
    return { ok: false, message: `Could not press "${truncate(combo, 40)}": ${shortError(err)}. Use names like Enter, Tab, Escape, ArrowDown, Control+A.` };
  }
  return { ok: true, did: `Pressed ${combo}` };
}
