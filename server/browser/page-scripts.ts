/*
 * The element scan runs INSIDE web pages (through evaluateHandleIn). It must be self-contained (no imports, no outer
 * variables) and must not write attributes, properties or globals into the page: results go back to Node as values
 * or as JS handles.
 */

export interface ScanArg {
  /** Where this frame's content box starts in main-viewport CSS pixels. */
  offsetX: number;
  offsetY: number;
  /** Part of this frame that is visible in the main viewport, in the frame's own coordinates (w/h 0 = none). */
  clip: { x: number; y: number; w: number; h: number };
  isMain: boolean;
  /** The frame is served by a payment provider: every field in it is a payment field. */
  paymentFrame: boolean;
  /** Upper bound of elements returned for this frame. */
  limit: number;
}

export interface RawElement {
  tag: string;
  role: string;
  name: string;
  attrs: Record<string, string>;
  x: number;
  y: number;
  inViewport: boolean;
  sensitive?: 'password' | 'payment';
  box?: { x: number; y: number; width: number; height: number };
}

export interface FrameScan {
  elements: RawElement[];
  flags: string[];
  /** Main frame only. */
  scroll: { x: number; y: number; pageHeight: number; atBottom: boolean } | null;
  /** Main frame only: de-duplicated visible text of dialogs, alerts and the main content. */
  text: string;
  title: string;
}

/** Kept on the Node side as a handle: `els[i]` is the DOM element described by `data.elements[i]`. */
export interface ScanResult {
  els: Element[];
  data: FrameScan;
}

/** Collect the visible interactive elements of the current document (piercing open shadow roots). */
export function scanFrame(arg: ScanArg): ScanResult {
  const STRONG_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'switch',
    'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem',
  ]);
  const SKIP_TAGS = new Set([
    'html', 'head', 'body', 'script', 'style', 'noscript', 'template', 'meta', 'link', 'title', 'br', 'hr', 'iframe',
    'frame', 'path', 'g', 'defs', 'use', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse', 'stop', 'tspan',
    'lineargradient', 'radialgradient', 'clippath', 'mask', 'symbol', 'option', 'optgroup', 'source', 'track', 'param',
  ]);
  // Keep in step with PAY_HINT in page-probes.ts (in-page functions cannot share constants).
  const PAY_RE =
    /card.?num|cardnumber|cc.?num|credit.?card|\bcvc\b|\bcvv2?\b|\bcsc\b|security.?code|card.?code|card.?verification|expir|exp.?date|exp.?month|exp.?year|\bmm\s*\/\s*yy|\bmm\s*\/\s*jj|karten.?nummer|kreditkarte|pr(ü|ue)fnummer|pr(ü|ue)fziffer|sicherheitscode|ablaufdatum|g(ü|ue)ltig bis|num(é|e)ro de (la )?carte|cryptogramme|date d.expiration|n(ú|u)mero de (la )?tarjeta|fecha de (vencimiento|caducidad)|n(ú|u)mero do cart(ã|a)o|validade do cart|numero (della )?carta|scadenza (della )?carta|kaart.?nummer|vervaldatum|kort.?nummer/i;
  const PASSWORD_RE =
    /passw(or)?d|passcode|passphrase|kennwort|mot de passe|contrase(ñ|n)a|senha|wachtwoord|l(ö|o)senord|passord|adgangskode|salasana|has(ł|l)o|\bparola\b|\bheslo\b|jelsz(ó|o)|şifre|пароль|パスワード|密码|密碼|비밀번호/i;
  const clean = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
  const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const styles = new Map<Element, CSSStyleDeclaration>();
  const style = (el: Element): CSSStyleDeclaration => {
    let s = styles.get(el);
    if (!s) {
      s = getComputedStyle(el);
      styles.set(el, s);
    }
    return s;
  };
  const parentOf = (el: Element): Element | null => el.parentElement ?? ((el.parentNode as ShadowRoot | null)?.host ?? null);
  const isField = (el: Element, tag: string, type: string): boolean =>
    (tag === 'input' && !['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color'].includes(type)) ||
    tag === 'textarea' ||
    tag === 'select' ||
    (el as HTMLElement).isContentEditable ||
    ['textbox', 'searchbox', 'combobox', 'spinbutton'].includes(el.getAttribute('role') ?? '');

  // ── walk the document and open shadow roots
  const all: Element[] = [];
  const roots: (Document | ShadowRoot)[] = [document];
  while (roots.length && all.length < 25_000) {
    const root = roots.shift() as Document | ShadowRoot;
    for (const el of Array.from(root.querySelectorAll('*'))) {
      all.push(el);
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }

  // ── pick candidates
  const vwLocal = window.innerWidth;
  const vhLocal = window.innerHeight;
  const chosen = new Set<Element>();
  const weak = new Set<Element>();
  const fixed: Element[] = [];
  for (const el of all) {
    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) continue;
    const role = (el.getAttribute('role') ?? '').split(' ')[0] ?? '';
    let strong = false;
    if (tag === 'a') strong = el.hasAttribute('href');
    else if (tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'summary') strong = true;
    else if (tag === 'input') strong = (el as HTMLInputElement).type !== 'hidden';
    if (!strong && STRONG_ROLES.has(role)) strong = true;
    if (!strong && (el as HTMLElement).isContentEditable) {
      const parent = parentOf(el) as HTMLElement | null;
      strong = !(parent && parent.isContentEditable);
    }
    const s = style(el);
    if (s.position === 'fixed' || s.position === 'sticky') fixed.push(el);
    if (strong) {
      chosen.add(el);
      continue;
    }
    const tabIndex = el.getAttribute('tabindex');
    const clickable =
      el.hasAttribute('onclick') ||
      (el as HTMLElement).onclick != null ||
      (tabIndex !== null && Number(tabIndex) >= 0) ||
      s.cursor === 'pointer';
    if (!clickable) continue;
    const parent = parentOf(el);
    if (s.cursor === 'pointer' && parent && style(parent).cursor === 'pointer') continue;
    let covered = false;
    for (let p = parent, depth = 0; p && depth < 30; p = parentOf(p), depth++) {
      if (chosen.has(p)) {
        covered = true;
        break;
      }
    }
    if (covered) continue;
    chosen.add(el);
    weak.add(el);
  }

  // ── accessible name
  const nameOf = (el: Element, tag: string, type: string): string => {
    const aria = clean(el.getAttribute('aria-label'));
    if (aria) return aria;
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const root = el.getRootNode() as Document | ShadowRoot;
      const text = labelledBy
        .split(/\s+/)
        .map((id) => root.getElementById(id) ?? document.getElementById(id))
        .map((n) => (n ? (n as HTMLElement).innerText || n.textContent || '' : ''))
        .join(' ');
      if (clean(text)) return clean(text);
    }
    const labels = (el as HTMLInputElement).labels;
    if (labels && labels.length) {
      const text = clean(Array.from(labels).map((l) => l.innerText).join(' '));
      if (text) return text;
    }
    for (const attr of ['placeholder', 'alt', 'title']) {
      const v = clean(el.getAttribute(attr));
      if (v) return v;
    }
    if (tag === 'input' && ['submit', 'button', 'reset'].includes(type)) return clean((el as HTMLInputElement).value);
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return '';
    const text = clean((el as HTMLElement).innerText ?? el.textContent);
    if (text) return text;
    const img = el.querySelector('img[alt], [aria-label], svg title');
    if (img) return clean(img.getAttribute('alt') ?? img.getAttribute('aria-label') ?? img.textContent);
    return '';
  };

  const implicitRole = (el: Element, tag: string, type: string): string => {
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return (el as HTMLSelectElement).multiple ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      if (type === 'checkbox' || type === 'radio') return type;
      if (['submit', 'button', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (type === 'file') return '';
      return 'textbox';
    }
    if ((el as HTMLElement).isContentEditable) return 'textbox';
    return '';
  };

  const visibleCss = (el: Element, tag: string): boolean => {
    const opts = { checkVisibilityCSS: true, visibilityProperty: true, checkOpacity: tag !== 'input', opacityProperty: tag !== 'input' };
    if (typeof el.checkVisibility === 'function') return el.checkVisibility(opts);
    const s = style(el);
    return s.visibility !== 'hidden' && s.display !== 'none';
  };

  const hitPoint = (el: Element, x1: number, y1: number, x2: number, y2: number): { x: number; y: number } | null => {
    const root = el.getRootNode() as Document | ShadowRoot;
    const probe = typeof root.elementFromPoint === 'function' ? root : document;
    const cx = (x1 + x2) / 2;
    const points = [
      { x: cx, y: (y1 + y2) / 2 },
      { x: cx, y: y1 + (y2 - y1) * 0.25 },
      { x: cx, y: y1 + (y2 - y1) * 0.75 },
    ];
    for (const p of points) {
      const hit = probe.elementFromPoint(p.x, p.y);
      if (hit && (hit === el || el.contains(hit))) return p;
    }
    return null;
  };

  // ── measure and describe
  const clip = arg.clip;
  const els: Element[] = [];
  const elements: RawElement[] = [];
  const passwordVisible: boolean[] = [];
  for (const el of chosen) {
    if (elements.length >= arg.limit) break;
    const tag = el.tagName.toLowerCase();
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    if (weak.has(el) && rect.width * rect.height > vwLocal * vhLocal * 0.5) continue;
    if (!visibleCss(el, tag) || el.closest('[inert]')) continue;
    if (tag === 'label' && weak.has(el)) {
      const control = (el as HTMLLabelElement).control;
      if (control && chosen.has(control) && control.getBoundingClientRect().width >= 1) continue;
    }
    const x1 = Math.max(rect.left, clip.x);
    const y1 = Math.max(rect.top, clip.y);
    const x2 = Math.min(rect.right, clip.x + clip.w);
    const y2 = Math.min(rect.bottom, clip.y + clip.h);
    let inViewport = false;
    let cx = rect.left + rect.width / 2;
    let cy = rect.top + rect.height / 2;
    let box: RawElement['box'];
    if (x2 - x1 >= 1 && y2 - y1 >= 1) {
      const p = hitPoint(el, x1, y1, x2, y2);
      if (!p) continue; // covered by something else
      inViewport = true;
      cx = p.x;
      cy = p.y;
      box = { x: Math.round(x1 + arg.offsetX), y: Math.round(y1 + arg.offsetY), width: Math.round(x2 - x1), height: Math.round(y2 - y1) };
    }
    const type = tag === 'input' ? (el as HTMLInputElement).type.toLowerCase() : '';
    const attrs: Record<string, string> = {};
    if (type) attrs.type = type;
    const placeholder = clean(el.getAttribute('placeholder'));
    if (placeholder) attrs.placeholder = cut(placeholder, 60);
    let sensitive: RawElement['sensitive'];
    const autocomplete = (el.getAttribute('autocomplete') ?? '').toLowerCase();
    const field = isField(el, tag, type);
    const name = cut(nameOf(el, tag, type), 80);
    const hints = [el.getAttribute('name'), el.id, placeholder, el.getAttribute('aria-label'), name].join(' ');
    if (type === 'password' || /(^|\s)(current|new)-password\b/.test(autocomplete)) sensitive = 'password';
    else if (field && tag !== 'select' && PASSWORD_RE.test(hints)) sensitive = 'password';
    else if (
      field &&
      (arg.paymentFrame ||
        /(^|\s)cc-/.test(autocomplete) ||
        PAY_RE.test(hints))
    ) {
      sensitive = 'payment';
    }
    if (tag === 'select') {
      const select = el as HTMLSelectElement;
      const options = Array.from(select.options);
      attrs.value = cut(clean(select.selectedOptions[0]?.label ?? ''), 60);
      const labels = options.slice(0, 12).map((o) => cut(clean(o.label), 40));
      attrs.options = labels.join(' | ') + (options.length > 12 ? ` (+${options.length - 12} more)` : '');
    } else if ((tag === 'input' && field) || tag === 'textarea') {
      const value = (el as HTMLInputElement).value ?? '';
      if (sensitive) {
        if (value) attrs.filled = 'true';
      } else {
        attrs.value = cut(value.replace(/\s+/g, ' '), 60);
      }
    }
    if (tag === 'input' && (type === 'checkbox' || type === 'radio')) attrs.checked = String((el as HTMLInputElement).checked);
    else if (el.getAttribute('aria-checked')) attrs.checked = el.getAttribute('aria-checked') ?? '';
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') attrs.disabled = 'true';
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) attrs.expanded = expanded;
    if (tag === 'a') {
      const href = (el as HTMLAnchorElement).href;
      if (href) attrs.href = cut(href, 120);
    }
    const explicitRole = (el.getAttribute('role') ?? '').split(' ')[0] ?? '';
    els.push(el);
    passwordVisible.push(sensitive === 'password');
    elements.push({
      tag,
      role: explicitRole || implicitRole(el, tag, type),
      name,
      attrs,
      x: Math.round(cx + arg.offsetX),
      y: Math.round(cy + arg.offsetY),
      inViewport,
      ...(sensitive ? { sensitive } : {}),
      ...(box ? { box } : {}),
    });
  }

  // ── flags
  const flags: string[] = [];
  const shown = (el: Element | null): boolean => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && visibleCss(el, el.tagName.toLowerCase());
  };
  if (passwordVisible.some(Boolean)) flags.push('login-form');
  const dialogs = Array.from(document.querySelectorAll('dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]')).filter(shown);
  if (dialogs.length) flags.push('dialog-open');
  const cmp = document.querySelector(
    '#onetrust-banner-sdk, #CybotCookiebotDialog, #truste-consent-track, .qc-cmp2-container, #didomi-notice, #didomi-popup, .fc-consent-root, #usercentrics-root, .cc-window, #cookie-banner, #cookie-consent, #cookieConsent, .cookie-banner, .cookie-consent',
  );
  const consentText = /cookie|consent|gdpr|ccpa|privacy (settings|preferences|choices)/i;
  if (
    shown(cmp) ||
    fixed.slice(0, 40).some((el) => {
      if (!shown(el)) return false;
      const text = ((el as HTMLElement).innerText ?? '').slice(0, 3000);
      return consentText.test(text) && el.querySelector('button, a, [role=button]') !== null;
    })
  ) {
    flags.push('cookie-banner');
  }
  const captchaMarker = document.querySelector(
    '.g-recaptcha:not([data-size=invisible]), .h-captcha, .cf-turnstile, #px-captcha, #captcha, [data-sitekey]:not([data-size=invisible]), iframe[src*="/recaptcha/"][src*="bframe"], iframe[src*="hcaptcha.com"], iframe[src*="challenges.cloudflare.com"], iframe[src*="arkoselabs"], iframe[src*="funcaptcha"]',
  );
  let captcha = shown(captchaMarker);

  // ── main-frame extras
  let scroll: FrameScan['scroll'] = null;
  let text = '';
  if (arg.isMain) {
    const doc = document.documentElement;
    const pageHeight = Math.max(doc.scrollHeight, document.body?.scrollHeight ?? 0);
    scroll = {
      x: Math.round(window.scrollX),
      y: Math.round(window.scrollY),
      pageHeight,
      atBottom: window.scrollY + window.innerHeight >= pageHeight - 2,
    };
    const parts: string[] = [];
    for (const el of Array.from(document.querySelectorAll('[role=alert]')).filter(shown).slice(0, 5)) parts.push((el as HTMLElement).innerText);
    for (const el of dialogs.slice(0, 3)) parts.push((el as HTMLElement).innerText);
    const main = Array.from(document.querySelectorAll('main, [role=main], article')).find(
      (el) => shown(el) && ((el as HTMLElement).innerText ?? '').length >= 200,
    );
    parts.push((main as HTMLElement | undefined)?.innerText ?? document.body?.innerText ?? '');
    const seen = new Set<string>();
    const lines: string[] = [];
    let size = 0;
    for (const line of parts.join('\n').split('\n')) {
      const l = clean(line);
      if (!l || seen.has(l)) continue;
      seen.add(l);
      lines.push(l);
      size += l.length + 1;
      if (size > 3000) break;
    }
    text = lines.join('\n').slice(0, 3000);
    const challenge =
      /verify (that )?you are (a )?human|are you a robot|i'?m not a robot|checking (if the site connection is secure|your browser)|press (&|and) hold|unusual traffic|complete the security check|confirm you are (a )?human/i;
    if (challenge.test(`${document.title}\n${text.slice(0, 1500)}`)) captcha = true;
  }
  if (captcha) flags.push('captcha');
  return { els, data: { elements, flags, scroll, text, title: arg.isMain ? document.title : '' } };
}
