import type { Frame, JSHandle } from 'playwright-core';

/*
 * Running in-page functions, and the small probes the actions use. The probes run INSIDE web pages: they must be
 * self-contained (no imports, no outer variables) and must not write attributes, properties or globals into the page.
 */

/**
 * Serialise an in-page function with a `__name` shim: development transpilers (tsx / esbuild keepNames) insert calls
 * to that helper into function bodies, and the page does not have it.
 */
function program(fn: (arg: never) => unknown, arg: unknown): string {
  return `(() => { const __name = (f) => f; return (${fn.toString()})(${JSON.stringify(arg)}); })()`;
}

export async function evaluateIn<A, R>(frame: Frame, fn: (arg: A) => R, arg: A): Promise<Awaited<R>> {
  return (await frame.evaluate(program(fn as (arg: never) => unknown, arg))) as Awaited<R>;
}

export async function evaluateHandleIn<A, R>(frame: Frame, fn: (arg: A) => R, arg: A): Promise<JSHandle<R>> {
  return (await frame.evaluateHandle(program(fn as (arg: never) => unknown, arg))) as JSHandle<R>;
}

/** A cheap fingerprint of the visible state, to tell the model when an action changed nothing. */
export function pageSignature(): string {
  const active = document.activeElement;
  // A hash of the text, not only its length: "Clicks: 1" → "Clicks: 2" is a change of the same length.
  const text = document.body?.innerText ?? '';
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
  return [
    location.href,
    document.title,
    `${text.length}:${hash}`,
    document.getElementsByTagName('*').length,
    document.querySelectorAll(':checked').length,
    document.querySelectorAll('[aria-expanded=true], [aria-selected=true], [aria-checked=true], details[open], dialog[open]').length,
    Math.round(window.scrollX),
    Math.round(window.scrollY),
    active ? `${active.tagName}#${active.id}` : '',
  ].join('|');
}

/** Short description of what sits at a viewport point (for coordinate clicks). */
export function describePoint(p: { x: number; y: number }): string {
  const hit = document.elementFromPoint(p.x, p.y);
  if (!hit) return 'nothing (outside the page)';
  const target = hit.closest('a, button, input, select, textarea, label, summary, [role], [onclick], [tabindex]') ?? hit;
  const tag = target.tagName.toLowerCase();
  if (tag === 'iframe') return 'an embedded frame';
  const label = (target.getAttribute('aria-label') ?? (target as HTMLElement).innerText ?? target.getAttribute('placeholder') ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return label ? `${tag} "${label}"` : tag;
}

/** Whole-document readable text (innerText) of one frame. */
export function frameText(): string {
  return document.body?.innerText ?? document.documentElement?.textContent ?? '';
}

/** Scroll the page by a fraction of the viewport; reports the position afterwards. */
export function scrollPage(arg: { dx: number; dy: number }): { before: number; after: number; beforeX: number; afterX: number; height: number; vh: number } {
  const before = window.scrollY;
  const beforeX = window.scrollX;
  window.scrollBy({ left: arg.dx * window.innerWidth, top: arg.dy * window.innerHeight, behavior: 'instant' });
  const height = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0);
  return { before, after: window.scrollY, beforeX, afterX: window.scrollX, height, vh: window.innerHeight };
}

/** Whether the focused element (or the focused frame) accepts text, and whether it is a payment field. */
export function focusInfo(): { editable: boolean; payment: boolean; password: boolean; frameSrc: string | null } {
  let el: Element | null = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body) return { editable: false, payment: false, password: false, frameSrc: null };
  const tag = el.tagName.toLowerCase();
  if (tag === 'iframe') return { editable: true, payment: false, password: false, frameSrc: (el as HTMLIFrameElement).src || null };
  const type = tag === 'input' ? (el as HTMLInputElement).type.toLowerCase() : '';
  const editable = tag === 'textarea' || (el as HTMLElement).isContentEditable || (tag === 'input' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'range', 'color'].includes(type));
  const autocomplete = (el.getAttribute('autocomplete') ?? '').toLowerCase();
  // The visible label counts too: a field may be identified only by <label for=…>Card number</label>.
  const labels = Array.from((el as HTMLInputElement).labels ?? []).map((l) => l.innerText);
  const labelledBy = (el.getAttribute('aria-labelledby') ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => (document.getElementById(id) as HTMLElement | null)?.innerText ?? '');
  const hint = [el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('title'), ...labels, ...labelledBy].join(' ');
  // Keep in step with PAY_RE in page-scripts.ts.
  const PAY_HINT =
    /card.?num|cardnumber|cc.?num|credit.?card|\bcvc\b|\bcvv2?\b|\bcsc\b|security.?code|card.?code|card.?verification|expir|exp.?date|exp.?month|exp.?year|\bmm\s*\/\s*yy|\bmm\s*\/\s*jj|karten.?nummer|kreditkarte|pr(ü|ue)fnummer|pr(ü|ue)fziffer|sicherheitscode|ablaufdatum|g(ü|ue)ltig bis|num(é|e)ro de (la )?carte|cryptogramme|date d.expiration|n(ú|u)mero de (la )?tarjeta|fecha de (vencimiento|caducidad)|n(ú|u)mero do cart(ã|a)o|validade do cart|numero (della )?carta|scadenza (della )?carta|kaart.?nummer|vervaldatum|kort.?nummer/i;
  const payment = /(^|\s)cc-/.test(autocomplete) || PAY_HINT.test(hint);
  return { editable, payment, password: type === 'password', frameSrc: null };
}
