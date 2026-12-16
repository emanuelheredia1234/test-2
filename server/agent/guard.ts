import type { AutonomyMode } from '../../shared/types';
import type { PageElement, PageSnapshot } from '../browser/types';
import { slugify } from '../util/misc';
import { type Grant, type GrantKind, liveGrants, openGrants, type OutboundView, pageHost, siteLimit, totalLimit } from './grants';
import { money } from './tools/shared';
import type { RunState, ToolOutcome } from './types';

/**
 * Backstop checks that run before a tool executes. The system prompt is the primary guide; this catches the cases
 * where acting without the owner would be costly or irreversible: payment-card fields, purchases, clicks and key
 * presses that make something visible to other people (depending on the autonomy mode), and runaway posting.
 *
 * Owner approvals are grants (see grants.ts): one kind of action on one site, used once. The guard names the grant an
 * allowed action uses; the executor uses it up once the action has run.
 */

const PURCHASE =
  /\b(buy|buy now|pay|pay now|purchase|place (your |my )?order|order now|complete (your |my )?(order|purchase|payment)|confirm (and pay|purchase|order|payment)|checkout|check out|proceed to (checkout|payment)|continue to (checkout|payment|billing)|start (my |your |paid )?subscription|upgrade|donate|boost|promote|(get|go|try) (premium|pro|plus)|(choose|select) (this |a |the )?plan|start (my |your |a )?(free )?trial|launch (the |my |your )?(campaign|ad|ads)|publish (the |my |your )?ads?|create (an )?ad|add funds|top up|kaufen|bestellen|bezahlen|zahlen|zahlungspflichtig|acheter|commander|payer|comprar|pagar|comprar ahora|abonnieren)\b/i;
/**
 * Purchase-flow buttons that lead to the checkout rather than commit the payment: they need an approved spend for the
 * site (and a price within it) but do not use it up, so "Proceed to checkout" and then "Pay now" is one purchase.
 */
const CHECKOUT_STEP = /^\s*(checkout|check out|go to checkout|proceed to (checkout|payment)|continue to (checkout|payment|billing)|(choose|select) (this |a |the )?plan|upgrade|(get|go|try) (premium|pro|plus)|zur kasse|weiter zur (kasse|zahlung))\s*$/i;
const SIGNUP =
  /\b(sign ?up|register|create (an |your |a |new |my )?account|join (now|free|for free|today)|agree (&|and) join|open (an )?account|registrieren|konto erstellen|s.inscrire|cr(é|e)er (un )?compte|registrarse|crear (una )?cuenta|criar conta|cadastre-se)\b/i;
const EXTERNAL =
  /\b(post|publish|send|submit|tweet|retweet|repost|share|reply|comment|subscribe|invite|connect|follow|go live|schedule|senden|absenden|ver(ö|o)ffentlichen|posten|antworten|teilen|kommentieren|envoyer|publier|r(é|e)pondre|partager|commenter|enviar|publicar|responder|compartir|comentar)\b/i;
/** A price in a label or a line of page text: "$29", "29 €", "USD 480", "1.299,00 EUR". */
const PRICE =
  /(?:([$€£¥₹])|\b(usd|eur|gbp|chf|cad|aud)\s?)\s?(\d[\d.,\s]*\d|\d)|(\d[\d.,\s]*\d|\d)\s?(?:([$€£¥₹])|(usd|eur|gbp|chf|cad|aud)\b)/gi;
const SYMBOL_CURRENCY: Record<string, string> = { $: 'USD', '€': 'EUR', '£': 'GBP', '¥': 'JPY', '₹': 'INR' };
const TOTAL_LINE = /\b(total|amount due|due today|you pay|gesamt|summe|zu zahlen|montant|à payer|importe|a pagar)\b/i;

function parseAmount(raw: string): number | null {
  let s = raw.replace(/\s/g, '');
  // "1.299,00" / "1,299.00" / "29,99": the last separator followed by 1-2 digits is the decimal point.
  const dec = /[.,](\d{1,2})$/.exec(s);
  const whole = (dec ? s.slice(0, -dec[0].length) : s).replace(/[.,]/g, '');
  s = dec ? `${whole}.${dec[1]}` : whole;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export interface Price {
  amount: number;
  /** ISO code; "$" counts as USD. */
  currency: string;
}

/** Every price shown in `text`, with its currency. */
export function pricesIn(text: string): Price[] {
  const out: Price[] = [];
  for (const m of text.matchAll(PRICE)) {
    const amount = parseAmount(m[3] ?? m[4] ?? '');
    const sign = m[1] ?? m[5];
    const code = m[2] ?? m[6];
    if (amount !== null) out.push({ amount, currency: sign ? SYMBOL_CURRENCY[sign]! : code!.toUpperCase() });
  }
  return out;
}

/** The largest price shown in `text` (null when none). */
export function priceIn(text: string): number | null {
  const all = pricesIn(text);
  return all.length ? Math.max(...all.map((p) => p.amount)) : null;
}

const largest = (prices: Price[]): Price | null => prices.reduce<Price | null>((best, p) => (best === null || p.amount > best.amount ? p : best), null);

export type ClickKind = 'purchase' | 'signup' | 'external' | null;

export function classifyClick(name: string): ClickKind {
  const n = name.replace(/\s+/g, ' ').trim();
  if (!n) return null;
  if (PURCHASE.test(n)) return 'purchase';
  // A button that names a price ("Subscribe – $29/month", "Get it for 9 €") costs money.
  if ((priceIn(n) ?? 0) > 0) return 'purchase';
  if (SIGNUP.test(n)) return 'signup';
  if (EXTERNAL.test(n)) return 'external';
  return null;
}

/**
 * The element a click targets: by index; for coordinates, the smallest listed element whose visible box contains the
 * point (an off-centre click on a wide button is still that button), else the element whose centre is nearest (within 40 px).
 */
export function clickTarget(snapshot: PageSnapshot | null, args: Record<string, unknown>): PageElement | null {
  if (!snapshot) return null;
  if (typeof args.index === 'number') return snapshot.elements.find((e) => e.index === args.index) ?? null;
  if (typeof args.x !== 'number' || typeof args.y !== 'number') return null;
  const { x, y } = args as { x: number; y: number };
  const containing = snapshot.elements
    .filter((e) => e.inViewport && e.box && x >= e.box.x && x <= e.box.x + e.box.width && y >= e.box.y && y <= e.box.y + e.box.height)
    .sort((a, b) => a.box!.width * a.box!.height - b.box!.width * b.box!.height);
  if (containing[0]) return containing[0];
  let best: PageElement | null = null;
  let bestDist = 40;
  for (const e of snapshot.elements) {
    if (!e.inViewport) continue;
    const d = Math.hypot(e.x - (args.x as number), e.y - (args.y as number));
    if (d <= bestDist) {
      best = e;
      bestDist = d;
    }
  }
  return best;
}

function elementLabel(e: PageElement): string {
  const type = (e.attrs.type ?? '').toLowerCase();
  const text = e.name || e.attrs.value || '';
  if (!text && type === 'submit') return 'Submit';
  return text;
}

export interface GuardInput {
  tool: string;
  args: Record<string, unknown>;
  snapshot: PageSnapshot | null;
  autonomy: AutonomyMode;
  state: RunState;
  /** 1-based number of the current step. */
  step?: number;
  /** Today's outbound counts and the campaign's known sites; without it no daily limit applies and no site is known. */
  outbound?: OutboundView | null;
  /** For `press`: the element this step typed into just before, when known (the snapshot does not show focus). */
  focused?: PageElement | null;
  now?: number;
}

export interface GuardVerdict {
  /** The refusal for the model, or null when the tool may run. */
  refusal: ToolOutcome | null;
  /** The grant this action uses up once it has run. */
  useGrant?: string;
  /** A publishing or messaging action on this host: counted against the daily limit once it has run. */
  publishOn?: string;
}

const allow = (extra: Omit<GuardVerdict, 'refusal'> = {}): GuardVerdict => ({ refusal: null, ...extra });
const deny = (text: string): GuardVerdict => ({ refusal: refuse(text) });

/** Returns a refusal for the model, or null when the tool may run. */
export function checkGuard(input: GuardInput): ToolOutcome | null {
  return guardAction(input).refusal;
}

/** The guard's decision, with the grant to use up and the outbound action to count when the tool has run. */
export function guardAction(input: GuardInput): GuardVerdict {
  const { tool, args, snapshot, autonomy, state } = input;
  const now = input.now ?? Date.now();
  const host = pageHost(snapshot?.url);
  const grant = (kind: GrantKind, site: string): Grant | undefined => liveGrants(state, kind, site, now)[0];

  if (tool === 'type' && typeof args.index === 'number') {
    const el = snapshot?.elements.find((e) => e.index === args.index);
    if (el?.sensitive === 'payment') {
      return deny(
        `Refused: [${el.index}] is a payment-card field. You never type card details; the owner enters them through "take control" in the live browser. If the purchase is approved (request_spend), call ask_owner with kind "payment" and wait_here=true so the owner can fill in the card, then continue.`,
      );
    }
  }

  if (tool === 'save_landing_page' && args.publish === true && autonomy === 'supervised') {
    const slug = slugify(String(args.slug ?? args.title ?? ''));
    const g = grant('publish_page', slug);
    if (g) return allow({ useGrant: g.id });
    return deny(
      `Blocked by the "supervised" autonomy setting: publishing a landing page makes it public. Save it with publish=false (a draft the owner can preview), then ask_owner with kind "approval", action "publish_page" and site "${slug}", and publish once approved.`,
    );
  }

  if (tool === 'save_file' && args.public === true && autonomy === 'supervised') {
    const name = String(args.name ?? '').trim().toLowerCase();
    const g = grant('public_file', name);
    if (g) return allow({ useGrant: g.id });
    return deny(
      `Blocked by the "supervised" autonomy setting: public=true gives the file a URL anyone can open. Save it with public=false, then ask_owner with kind "approval", action "public_file" and site "${name}", and make it public once approved.`,
    );
  }

  if (tool === 'fill_credentials' && args.submit !== false && autonomy !== 'full' && looksLikeSignup(snapshot)) {
    const g = grant('signup', host);
    if (g) return allow({ useGrant: g.id });
    return deny(
      `Blocked by the "${autonomy}" autonomy setting: this looks like a sign-up form, and fill_credentials presses Enter afterwards, which would create the account. Call fill_credentials with submit=false, then ask_owner with kind "approval", action "signup" and site "${host}" before clicking the sign-up button.`,
    );
  }

  const keyboard = keyboardSubmit(tool, args, snapshot, input.focused ?? null);
  if (keyboard) {
    if (looksLikeSignup(snapshot)) {
      if (autonomy === 'full') return allow();
      const g = grant('signup', host);
      if (g) return allow({ useGrant: g.id });
      return deny(
        `Blocked by the "${autonomy}" autonomy setting: this looks like a sign-up form, and pressing Enter would create the account. Type without enter, then ask_owner with kind "approval", action "signup" and site "${host}" before clicking the sign-up button.`,
      );
    }
    if (keyboard === 'exempt') return allow();
    return publishing(input, host, now, {
      supervised: `Blocked by the "supervised" autonomy setting: pressing Enter here can submit a form (post, send, sign up) without the check a click gets. Type without enter, then click the form's button: buttons that publish or send need ask_owner with kind "approval" (action "post", site "${host}") first; other buttons (search, next, log in) do not.`,
      balanced: `Blocked by the "balanced" autonomy setting: pressing Enter here can post or send on ${host || 'this site'}, where you have not published for this product yet. Type without enter and click the form's button instead (search, next and log in buttons need no approval); the first post or message on a new site needs ask_owner with kind "approval", action "post" and site "${host}".`,
    });
  }

  let label: string;
  let verb: string;
  if (tool === 'click') {
    const el = clickTarget(snapshot, args);
    if (!el || isNavigationLink(el, snapshot)) return allow();
    label = elementLabel(el);
    verb = 'clicking';
  } else if (tool === 'select') {
    // A dropdown that submits its form on change ("Publish now", "Send to all") acts like the option's button.
    label = typeof args.option === 'string' ? args.option : '';
    verb = 'choosing';
  } else {
    return allow();
  }
  const kind = classifyClick(label);
  if (!kind) return allow();
  const quoted = `"${label.replace(/\s+/g, ' ').trim().slice(0, 60)}"`;

  if (kind === 'purchase') return purchase(state, label, quoted, verb, snapshot, host, now);
  if (kind === 'signup') {
    if (autonomy === 'full') return allow();
    const g = grant('signup', host);
    if (g) return allow({ useGrant: g.id });
    return deny(needsApproval(autonomy, `${verb} ${quoted} creates an account`, 'signup', host));
  }
  return publishing(input, host, now, {
    supervised: needsApproval('supervised', `${verb} ${quoted} makes something visible to other people`, 'post', host),
    balanced: `Blocked by the "balanced" autonomy setting: ${verb} ${quoted} would be your first post or message on ${host || 'this site'}, a site you have not published on for this product. First call ask_owner with kind "approval", action "post" and site "${host}", describing exactly what you will publish or send (wait_here=true to wait for the answer). After one approved post the site counts as known and further posts there need no approval.`,
  });
}

/** A publishing or messaging action on `host`: the daily limit in every mode, then the autonomy mode. */
function publishing(input: GuardInput, host: string, now: number, refusals: { supervised: string; balanced: string }): GuardVerdict {
  const { autonomy, state, outbound } = input;
  if (outbound && host) {
    const day = outbound.day;
    const onSite = day.hosts[host] ?? 0;
    const limit = siteLimit(day, host);
    if (onSite >= limit) {
      return deny(
        `Daily limit reached: ${onSite} posts and messages on ${host} today (limit ${limit}). The limit guards against bulk messaging: stop posting and messaging on ${host} for today and move on to other work. Only if the owner wants more today: ask_owner with kind "approval", action "more_posts" and site "${host}".`,
      );
    }
    if (day.total >= totalLimit(day)) {
      return deny(
        `Daily limit reached: ${day.total} posts and messages today across all sites (limit ${totalLimit(day)}). The limit guards against bulk messaging: stop posting and messaging for today and do other work (research, content, pages, follow-ups that need no sending). Only if the owner wants more today: ask_owner with kind "approval", action "more_posts" and site "all".`,
      );
    }
  }
  const publishOn = host || undefined;
  if (autonomy === 'full') return allow({ publishOn });
  if (autonomy === 'balanced' && host && outbound?.known.includes(host)) return allow({ publishOn });
  const g = liveGrants(state, 'post', host, now)[0];
  if (g) return allow({ useGrant: g.id, publishOn });
  return deny(autonomy === 'supervised' ? refusals.supervised : refusals.balanced);
}

/** A purchase button: needs an approved spend for this site, and a shown price within it; commits use it up. */
function purchase(state: RunState, label: string, quoted: string, verb: string, snapshot: PageSnapshot | null, host: string, now: number): GuardVerdict {
  const grants = liveGrants(state, 'purchase', host, now);
  if (grants.length === 0) {
    const elsewhere = openGrants(state, now).filter((g) => g.kind === 'purchase').map((g) => g.site);
    return deny(
      `Blocked: ${verb} ${quoted} looks like a purchase. Call request_spend (amount_usd, description, site "${host}") first; an approved spend covers one purchase on that site only${
        elsewhere.length ? ` (yours is for ${[...new Set(elsewhere)].join(', ')})` : ''
      }. Card details are always entered by the owner.`,
    );
  }
  const price = shownPrice(label, snapshot);
  let pick: Grant | undefined;
  if (price) {
    const sameCurrency = grants.filter((g) => (g.currency ?? 'USD') === price.currency);
    pick = sameCurrency.filter((g) => price.amount <= (g.amount ?? 0) + 0.005).sort((a, b) => (a.amount ?? 0) - (b.amount ?? 0))[0];
    if (!pick && sameCurrency.length === 0) {
      return deny(
        `Blocked: ${quoted} shows a price in ${price.currency} (${money(price.amount, price.currency)}), but the approved spend is in ${grants[0]!.currency ?? 'USD'}. Do not buy it yet: call request_spend again with price and currency as the page shows them.`,
      );
    }
    if (!pick) {
      const most = Math.max(...sameCurrency.map((g) => g.amount ?? 0));
      return deny(
        `Blocked: ${quoted} is for about ${price.amount} ${price.currency}, more than the ${most} ${price.currency} that was approved. Do not buy it; if it is really needed, call request_spend with the full amount first.`,
      );
    }
  } else {
    // No price visible: the approval still allows exactly one purchase here; use the largest so none is left over.
    pick = [...grants].sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0))[0];
  }
  return allow(CHECKOUT_STEP.test(label) && priceIn(label) === null ? {} : { useGrant: pick!.id });
}

/**
 * A link to another address is navigation, like the navigate tool: "Reply" or "Sign up" links open a form whose own
 * button is then checked. Links that stay on the page ("#", javascript:) run scripts and are checked like buttons.
 */
function isNavigationLink(el: PageElement, snapshot: PageSnapshot | null): boolean {
  if (el.tag !== 'a' && el.role !== 'link') return false;
  const href = el.attrs.href ?? '';
  if (!/^https?:\/\//i.test(href)) return false;
  const bare = (u: string) => u.split('#')[0]!.replace(/\/$/, '');
  return !snapshot || bare(href) !== bare(snapshot.url);
}

const LOGIN = /\b(log ?in|sign ?in|anmelden|einloggen|connexion|se connecter|iniciar sesi(ó|o)n|entrar|acceder)\b/i;
const SIGNUP_PATH = /\/(sign-?up|register|registration|join|create-account|registrieren|inscription|registro)\b/i;

/** A registration form rather than a sign-in: two password fields, a sign-up address, or a sign-up button and no sign-in one. */
function looksLikeSignup(snapshot: PageSnapshot | null): boolean {
  if (!snapshot) return false;
  const visible = snapshot.elements.filter((e) => e.inViewport);
  if (visible.filter((e) => e.sensitive === 'password').length >= 2) return true;
  let path = '';
  try {
    path = new URL(snapshot.url).pathname;
  } catch {
    // not a URL: no path signal
  }
  if (SIGNUP_PATH.test(path)) return true;
  const buttons = visible.filter((e) => e.role === 'button' || e.tag === 'button');
  if (!buttons.some((e) => classifyClick(elementLabel(e)) === 'signup')) return false;
  return !buttons.some((e) => LOGIN.test(elementLabel(e))) && !LOGIN.test(snapshot.title);
}

/** The price a purchase click commits to: in the button's label, else the largest "total" line of the page text. */
function shownPrice(label: string, snapshot: PageSnapshot | null): Price | null {
  const inLabel = largest(pricesIn(label));
  if (inLabel) return inLabel;
  let best: Price | null = null;
  for (const line of (snapshot?.textExcerpt ?? '').split('\n')) {
    if (!TOTAL_LINE.test(line)) continue;
    const p = largest(pricesIn(line));
    if (p && (best === null || p.amount > best.amount)) best = p;
  }
  return best;
}

const SEARCH_FIELD = /\bsearch\b/i;
/** Enter, and Space (which activates a focused button), alone or in a chord. */
const SUBMIT_KEY = /(^|\+)\s*(enter|numpadenter|space)$/i;

function isSearchField(el: PageElement): boolean {
  const type = (el.attrs.type ?? '').toLowerCase();
  return type === 'search' || el.role === 'searchbox' || el.role === 'combobox' || SEARCH_FIELD.test(`${el.name} ${el.attrs.placeholder ?? ''}`);
}

/**
 * Enter submits a single-line field's form, and chat composers and comment boxes send on Enter even in text areas;
 * which button that stands for is unknown, so it counts as publishing. Space on a focused button clicks it. Search
 * fields and password fields (signing in) are exempt. `press` acts on the focused element, which the snapshot does
 * not show: unless this step just typed into a known field, any Enter counts.
 */
function keyboardSubmit(tool: string, args: Record<string, unknown>, snapshot: PageSnapshot | null, focused: PageElement | null): 'submit' | 'exempt' | null {
  let el: PageElement | null | undefined;
  if (tool === 'press') {
    if (typeof args.keys !== 'string' || !SUBMIT_KEY.test(args.keys.trim())) return null;
    el = focused;
  } else if (tool === 'type' && args.enter === true) {
    el = typeof args.index === 'number' ? snapshot?.elements.find((e) => e.index === args.index) : focused;
  } else {
    return null;
  }
  if (el && (el.sensitive === 'password' || isSearchField(el))) return 'exempt';
  return 'submit';
}

function needsApproval(mode: AutonomyMode, what: string, action: 'signup' | 'post', host: string): string {
  return `Blocked by the "${mode}" autonomy setting: ${what}. First call ask_owner with kind "approval", action "${action}" and site "${host}", describing exactly what you will do (include the text you will publish or send; wait_here=true to wait for the answer). An approval covers one such action on that site; then repeat this.`;
}

function refuse(text: string): ToolOutcome {
  return { ok: false, text, brief: text.split('. ')[0] };
}
