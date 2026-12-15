import type { ElementHandle, Frame, JSHandle, Page } from 'playwright-core';
import type { PageElement } from './types';
import type { UrlGuard } from './guard';
import { evaluateHandleIn } from './page-probes';
import { scanFrame, type FrameScan, type RawElement, type ScanResult } from './page-scripts';
import { concealElements, scrubSecrets } from './secrets';

const MAX_FRAMES = 12;
const PER_FRAME_LIMIT = 800;
const FRAME_TIMEOUT_MS = 4_000;

const PAYMENT_HOSTS = [
  'stripe.com', 'stripe.network', 'paypal.com', 'paypalobjects.com', 'braintreegateway.com', 'braintree-api.com',
  'adyen.com', 'adyenpayments.com', 'squareup.com', 'squarecdn.com', 'checkout.com', 'recurly.com', 'chargebee.com',
  'authorize.net', 'worldpay.com', 'klarna.com', 'paddle.com', 'mollie.com', 'razorpay.com', 'payu.com',
];
const CAPTCHA_FRAME = /(google\.com|recaptcha\.net)\/recaptcha\/|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com|captcha-delivery\.com/i;

const hostOfUrl = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
};
const isPaymentHost = (host: string) => PAYMENT_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
const intersect = (a: Rect, b: Rect): Rect => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : { x, y, w: 0, h: 0 };
};

/** Node-side handle to one scanned frame; its elements stay referenced until the next observation disposes it. */
export interface FrameRef {
  frame: Frame;
  handle: JSHandle<ScanResult>;
}

export interface ElementRef {
  frameRef: FrameRef;
  local: number;
  element: PageElement;
}

/** What the latest observation's element indexes point at. */
export interface SnapshotRefs {
  tabId: string;
  url: string;
  scrollY: number;
  frames: FrameRef[];
  elements: Map<number, ElementRef>;
}

export interface ScanOutcome {
  elements: PageElement[];
  elementsText: string;
  omitted: number;
  flags: string[];
  text: string;
  title: string;
  scroll: { x: number; y: number; pageHeight: number; atBottom: boolean };
  frames: FrameRef[];
  refs: Map<number, ElementRef>;
  /** A password is shown in clear in the viewport (a "show password" toggle): no screenshot may be sent. */
  revealed: boolean;
}

interface FramePlan {
  frame: Frame;
  isMain: boolean;
  offset: { x: number; y: number };
  /** Visible part of the frame content, in main-viewport coordinates. */
  visible: Rect;
  element: ElementHandle | null;
  parentOffset: { x: number; y: number };
}

/** Lay out the frames to scan: the main frame plus up to 11 visible-sized child frames the guard allows. */
async function planFrames(page: Page, guard: UrlGuard, blocked: string[], viewport: { width: number; height: number }, flags: Set<string>): Promise<FramePlan[]> {
  const main: FramePlan = {
    frame: page.mainFrame(),
    isMain: true,
    offset: { x: 0, y: 0 },
    visible: { x: 0, y: 0, w: viewport.width, h: viewport.height },
    element: null,
    parentOffset: { x: 0, y: 0 },
  };
  const plans: FramePlan[] = [main];
  const queue: FramePlan[] = [main];
  while (queue.length && plans.length < MAX_FRAMES) {
    const parent = queue.shift() as FramePlan;
    const children = parent.frame.childFrames().filter((f) => !f.isDetached() && !guard.quickCheck(f.url(), blocked));
    const measured = await Promise.all(
      children.map(async (frame) => {
        try {
          const element = await frame.frameElement();
          const [box, inset] = await Promise.all([
            element.boundingBox(),
            element.evaluate((node) => {
              const e = node as HTMLElement;
              const s = getComputedStyle(e);
              const pl = parseFloat(s.paddingLeft) || 0;
              const pt = parseFloat(s.paddingTop) || 0;
              return {
                x: e.clientLeft + pl,
                y: e.clientTop + pt,
                w: e.clientWidth - pl - (parseFloat(s.paddingRight) || 0),
                h: e.clientHeight - pt - (parseFloat(s.paddingBottom) || 0),
              };
            }),
          ]);
          return box && inset.w >= 1 && inset.h >= 1 ? { frame, element, box, inset } : null;
        } catch {
          return null;
        }
      }),
    );
    for (const m of measured) {
      if (!m || plans.length >= MAX_FRAMES) continue;
      const offset = { x: m.box.x + m.inset.x, y: m.box.y + m.inset.y };
      const content = { x: offset.x, y: offset.y, w: m.inset.w, h: m.inset.h };
      const visible = intersect(content, parent.visible);
      if (CAPTCHA_FRAME.test(m.frame.url()) && !/size=invisible/.test(m.frame.url()) && visible.w >= 100 && visible.h >= 50) {
        flags.add('captcha');
      }
      const plan: FramePlan = { frame: m.frame, isMain: false, offset, visible, element: m.element, parentOffset: parent.offset };
      plans.push(plan);
      queue.push(plan);
    }
  }
  return plans;
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('frame did not answer in time')), ms))]);

/** Drop child-frame elements that the parent document covers (an overlay on top of the iframe). */
async function dropOccluded(plan: FramePlan, scan: FrameScan): Promise<boolean[]> {
  const keep = scan.elements.map(() => true);
  if (!plan.element) return keep;
  const points = scan.elements.map((e) => (e.inViewport ? { x: e.x - plan.parentOffset.x, y: e.y - plan.parentOffset.y } : null));
  if (!points.some(Boolean)) return keep;
  try {
    const hits = await plan.element.evaluate((iframe, pts) => {
      const root = iframe.getRootNode() as Document | ShadowRoot;
      return pts.map((p) => {
        if (!p) return true;
        const hit = root.elementFromPoint(p.x, p.y);
        return hit === iframe;
      });
    }, points);
    return hits;
  } catch {
    return keep;
  }
}

const IMPLIED_ROLE: Record<string, string> = { a: 'link', button: 'button', summary: 'button', textarea: 'textbox' };
function impliedRole(e: RawElement): string {
  if (e.tag === 'select') return 'combobox';
  if (e.tag !== 'input') return IMPLIED_ROLE[e.tag] ?? '';
  const t = e.attrs.type ?? 'text';
  if (t === 'checkbox' || t === 'radio') return t;
  if (['submit', 'button', 'reset', 'image'].includes(t)) return 'button';
  if (t === 'range') return 'slider';
  if (t === 'number') return 'spinbutton';
  if (t === 'search') return 'searchbox';
  if (t === 'file') return '';
  return 'textbox';
}

const BARE_ATTRS = new Set(['type', 'checked', 'disabled', 'expanded', 'filled']);

/** One line per element: `[12] button "Sign in" (640,220)`; coordinates only for elements in the viewport. */
export function formatElement(e: PageElement): string {
  const parts = [`[${e.index}]`, e.tag];
  if (e.role && e.role !== impliedRole(e)) parts.push(`role=${e.role}`);
  if (e.attrs.type) parts.push(`type=${e.attrs.type}`);
  if (e.name && e.name !== e.attrs.placeholder && e.name !== e.attrs.value) parts.push(JSON.stringify(e.name));
  for (const [k, v] of Object.entries(e.attrs)) {
    if (k === 'type') continue;
    parts.push(BARE_ATTRS.has(k) ? `${k}=${v}` : `${k}=${JSON.stringify(v)}`);
  }
  if (e.sensitive) parts.push(e.sensitive === 'password' ? '[password field]' : '[payment field]');
  if (e.inViewport) parts.push(`(${e.x},${e.y})`);
  return parts.join(' ');
}

/** Scan the page's frames and build the element list, its text rendering and the flags. */
export async function scanPage(
  page: Page,
  opts: { guard: UrlGuard; blocked: string[]; viewport: { width: number; height: number }; maxElements: number; secrets?: string[] },
): Promise<ScanOutcome> {
  const flags = new Set<string>();
  const plans = await planFrames(page, opts.guard, opts.blocked, opts.viewport, flags);
  const scans = await Promise.all(
    plans.map(async (plan) => {
      const clip = { x: plan.visible.x - plan.offset.x, y: plan.visible.y - plan.offset.y, w: plan.visible.w, h: plan.visible.h };
      const arg = {
        offsetX: plan.offset.x,
        offsetY: plan.offset.y,
        clip,
        isMain: plan.isMain,
        paymentFrame: !plan.isMain && isPaymentHost(hostOfUrl(plan.frame.url())),
        limit: PER_FRAME_LIMIT,
      };
      try {
        const handle = await withTimeout(evaluateHandleIn(plan.frame, scanFrame, arg), FRAME_TIMEOUT_MS);
        const data = await withTimeout(handle.evaluate((r) => r.data), FRAME_TIMEOUT_MS);
        const keep = plan.isMain ? data.elements.map(() => true) : await dropOccluded(plan, data);
        return { plan, handle, data, keep };
      } catch (err) {
        if (plan.isMain) throw err;
        return null;
      }
    }),
  );
  const frames: FrameRef[] = [];
  const candidates: { ref: FrameRef; local: number; raw: RawElement; order: number }[] = [];
  let main: FrameScan | null = null;
  let order = 0;
  for (const s of scans) {
    if (!s) continue;
    const ref: FrameRef = { frame: s.plan.frame, handle: s.handle };
    frames.push(ref);
    if (s.plan.isMain) main = s.data;
    for (const f of s.data.flags) flags.add(f);
    s.data.elements.forEach((raw, local) => {
      if (s.keep[local]) candidates.push({ ref, local, raw, order: order++ });
    });
  }
  const inView = candidates.filter((c) => c.raw.inViewport).sort((a, b) => Math.round(a.raw.y / 12) - Math.round(b.raw.y / 12) || a.raw.x - b.raw.x);
  const outside = candidates.filter((c) => !c.raw.inViewport);
  const kept = [...inView, ...outside].slice(0, Math.max(1, opts.maxElements));
  const refs = new Map<number, ElementRef>();
  const elements: PageElement[] = kept.map((c, i) => {
    const element: PageElement = { index: i + 1, ...c.raw };
    refs.set(element.index, { frameRef: c.ref, local: c.local, element });
    return element;
  });
  for (const plan of plans) void plan.element?.dispose().catch(() => undefined);
  const secrets = opts.secrets ?? [];
  const revealed = concealElements(elements, secrets);
  if (elements.some((e) => e.sensitive === 'payment')) flags.add('payment-form');
  const visibleLines = elements.filter((e) => e.inViewport).map(formatElement);
  const belowLines = elements.filter((e) => !e.inViewport).map(formatElement);
  const omitted = candidates.length - kept.length;
  const textParts = [...visibleLines];
  if (belowLines.length) textParts.push('--- below the fold ---', ...belowLines);
  if (omitted > 0) textParts.push(`(${omitted} more elements not listed; scroll to see them)`);
  return {
    elements,
    elementsText: textParts.join('\n'),
    omitted,
    flags: [...flags],
    text: scrubSecrets(main?.text ?? '', secrets),
    title: scrubSecrets(main?.title ?? '', secrets),
    scroll: main?.scroll ?? { x: 0, y: 0, pageHeight: opts.viewport.height, atBottom: true },
    frames,
    refs,
    revealed,
  };
}
