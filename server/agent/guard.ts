import type { AutonomyMode } from '../../shared/types';
import type { PageElement, PageSnapshot } from '../browser/types';
import type { RunState, ToolOutcome } from './types';

/**
 * Backstop checks that run before a tool executes. The system prompt is the primary guide; this catches the cases
 * where acting without the owner would be costly or irreversible: payment-card fields, purchases and (depending on the
 * autonomy mode) clicks that make something visible to other people.
 */

/** An owner approval (ask_owner kind "approval") is valid for this many steps of the same run. */
export const APPROVAL_WINDOW_STEPS = 12;

const PURCHASE =
  /\b(buy|buy now|pay|pay now|purchase|place (your |my )?order|order now|complete (your |my )?(order|purchase|payment)|confirm (and pay|purchase|order|payment)|checkout|check out|proceed to (checkout|payment)|continue to (checkout|payment|billing)|start (my |your |paid )?subscription|upgrade|donate|boost|promote|(get|go|try) (premium|pro|plus)|(choose|select) (this |a |the )?plan|start (my |your |a )?(free )?trial|launch (the |my |your )?(campaign|ad|ads)|publish (the |my |your )?ads?|create (an )?ad|add funds|top up|kaufen|bestellen|bezahlen|zahlen|zahlungspflichtig|acheter|commander|payer|comprar|pagar|comprar ahora|abonnieren)\b/i;
const SIGNUP =
  /\b(sign ?up|register|create (an |your |a |new |my )?account|join (now|free|for free|today)|agree (&|and) join|open (an )?account|registrieren|konto erstellen|s.inscrire|cr(é|e)er (un )?compte|registrarse|crear (una )?cuenta|criar conta|cadastre-se)\b/i;
const EXTERNAL =
  /\b(post|publish|send|submit|tweet|retweet|repost|share|reply|comment|subscribe|invite|connect|follow|go live|schedule|senden|absenden|ver(ö|o)ffentlichen|posten|antworten|teilen|kommentieren|envoyer|publier|r(é|e)pondre|partager|commenter|enviar|publicar|responder|compartir|comentar)\b/i;
/** A price in a label or a line of page text: "$29", "29 €", "USD 480", "1.299,00 EUR". */
const PRICE = /(?:[$€£¥₹]|\b(?:usd|eur|gbp|chf|cad|aud)\s?)\s?(\d[\d.,\s]*\d|\d)|(\d[\d.,\s]*\d|\d)\s?(?:[$€£¥₹]|(?:usd|eur|gbp|chf|cad|aud)\b)/gi;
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

/** The largest price shown in `text` (null when none). */
export function priceIn(text: string): number | null {
  let best: number | null = null;
  for (const m of text.matchAll(PRICE)) {
    const n = parseAmount(m[1] ?? m[2] ?? '');
    if (n !== null && (best === null || n > best)) best = n;
  }
  return best;
}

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
  step: number;
}

function hasRecentApproval(state: RunState, step: number): boolean {
  const at = state.flags.approvedAtStep;
  return typeof at === 'number' && step - at <= APPROVAL_WINDOW_STEPS;
}

/** Returns a refusal for the model, or null when the tool may run. */
export function checkGuard(input: GuardInput): ToolOutcome | null {
  const { tool, args, snapshot, autonomy, state, step } = input;

  if (tool === 'type' && typeof args.index === 'number') {
    const el = snapshot?.elements.find((e) => e.index === args.index);
    if (el?.sensitive === 'payment') {
      return refuse(
        `Refused: [${el.index}] is a payment-card field. You never type card details; the owner enters them through "take control" in the live browser. If the purchase is approved (request_spend), call ask_owner with kind "payment" and wait_here=true so the owner can fill in the card, then continue.`,
      );
    }
  }

  if (tool === 'save_landing_page' && args.publish === true && autonomy === 'supervised' && !hasRecentApproval(state, step)) {
    return refuse(
      `Blocked by the "supervised" autonomy setting: publishing a landing page makes it public. Save it with publish=false (a draft the owner can preview), then ask_owner with kind "approval" naming the page, and publish once approved (within ${APPROVAL_WINDOW_STEPS} steps).`,
    );
  }

  if (tool === 'save_file' && args.public === true && autonomy === 'supervised' && !hasRecentApproval(state, step)) {
    return refuse(
      `Blocked by the "supervised" autonomy setting: public=true gives the file a URL anyone can open. Save it with public=false, then ask_owner with kind "approval" naming the file, and make it public once approved (within ${APPROVAL_WINDOW_STEPS} steps).`,
    );
  }

  if (autonomy === 'supervised' && !hasRecentApproval(state, step) && isKeyboardSubmit(tool, args, snapshot)) {
    return refuse(
      `Blocked by the "supervised" autonomy setting: pressing Enter here can submit a form (post, send, sign up) without the check a click gets. Type without enter, then click the form's button: buttons that publish or send need ask_owner with kind "approval" first; other buttons (search, next, log in) do not.`,
    );
  }

  if (autonomy === 'balanced' && !hasRecentApproval(state, step) && isKeyboardSubmit(tool, args, snapshot) && looksLikeSignup(snapshot)) {
    return refuse(
      `Blocked by the "balanced" autonomy setting: this looks like a sign-up form, and pressing Enter would create the account. Type without enter, then ask_owner with kind "approval" before clicking the sign-up button.`,
    );
  }

  if (tool === 'fill_credentials' && args.submit !== false && autonomy !== 'full' && !hasRecentApproval(state, step) && looksLikeSignup(snapshot)) {
    return refuse(
      `Blocked by the "${autonomy}" autonomy setting: this looks like a sign-up form, and fill_credentials presses Enter afterwards, which would create the account. Call fill_credentials with submit=false, then ask_owner with kind "approval" before clicking the sign-up button.`,
    );
  }

  if (tool !== 'click') return null;
  const el = clickTarget(snapshot, args);
  if (!el) return null;
  const label = elementLabel(el);
  const kind = classifyClick(label);
  if (!kind) return null;
  const quoted = `"${label.slice(0, 60)}"`;
  const approved = hasRecentApproval(state, step);

  if (kind === 'purchase') {
    if (state.flags.spendApproved !== true) {
      return refuse(
        `Blocked: clicking ${quoted} looks like a purchase. Call request_spend (amount_usd, description) first; once a spend is approved in this run you can click it. Card details are always entered by the owner.`,
      );
    }
    const approvedUsd = typeof state.flags.spendApprovedUsd === 'number' ? state.flags.spendApprovedUsd : null;
    const price = shownPrice(label, snapshot);
    if (approvedUsd !== null && price !== null && price > approvedUsd * 1.25 + 1) {
      return refuse(
        `Blocked: ${quoted} is for about ${price}, more than the ${approvedUsd} USD that was approved. Do not buy it; if it is really needed, call request_spend with the full amount first.`,
      );
    }
    if (autonomy !== 'full' && !approved) return needsApproval(autonomy, quoted, 'spends money');
    return null;
  }
  if (kind === 'signup' && autonomy !== 'full' && !approved) return needsApproval(autonomy, quoted, 'creates an account');
  if (kind === 'external' && autonomy === 'supervised' && !approved) return needsApproval(autonomy, quoted, 'makes something visible to other people');
  return null;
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
function shownPrice(label: string, snapshot: PageSnapshot | null): number | null {
  const inLabel = priceIn(label);
  if (inLabel !== null) return inLabel;
  let best: number | null = null;
  for (const line of (snapshot?.textExcerpt ?? '').split('\n')) {
    if (!TOTAL_LINE.test(line)) continue;
    const p = priceIn(line);
    if (p !== null && (best === null || p > best)) best = p;
  }
  return best;
}

const SEARCH_FIELD = /\bsearch\b/i;

/**
 * Enter in a single-line field submits its form, and which button that stands for is unknown, so in supervised mode it
 * is gated like a publishing click. Search fields and text areas (Enter = new line) are exempt; `press` targets the
 * focused element, which the snapshot does not identify, so any Enter press counts.
 */
function isKeyboardSubmit(tool: string, args: Record<string, unknown>, snapshot: PageSnapshot | null): boolean {
  if (tool === 'press') return typeof args.keys === 'string' && /(^|\+|\s)enter$/i.test(args.keys.trim());
  if (tool !== 'type' || args.enter !== true) return false;
  const el = typeof args.index === 'number' ? snapshot?.elements.find((e) => e.index === args.index) : undefined;
  if (!el) return true;
  if (el.tag === 'textarea') return false;
  const type = (el.attrs.type ?? '').toLowerCase();
  return !(type === 'search' || el.role === 'searchbox' || el.role === 'combobox' || SEARCH_FIELD.test(`${el.name} ${el.attrs.placeholder ?? ''}`));
}

function needsApproval(mode: AutonomyMode, quoted: string, effect: string): ToolOutcome {
  return refuse(
    `Blocked by the "${mode}" autonomy setting: clicking ${quoted} ${effect}. First call ask_owner with kind "approval" describing exactly what you will do and where (include the text you will publish or send; wait_here=true to wait for the answer). Once approved, repeat this click within ${APPROVAL_WINDOW_STEPS} steps.`,
  );
}

function refuse(text: string): ToolOutcome {
  return { ok: false, text, brief: text.split('. ')[0] };
}
