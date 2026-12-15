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
  /\b(buy|buy now|pay|pay now|purchase|place (your |my )?order|order now|complete (your |my )?(order|purchase|payment)|confirm (and pay|purchase|order|payment)|checkout|proceed to (checkout|payment)|start (my |your |paid )?subscription|upgrade|donate)\b/i;
const SIGNUP = /\b(sign ?up|register|create (an |your |a |new )?account|join (now|free|for free|today)|open (an )?account)\b/i;
const EXTERNAL =
  /\b(post|publish|send|submit|tweet|retweet|repost|share|reply|comment|subscribe|invite|connect|follow|go live|schedule)\b/i;

export type ClickKind = 'purchase' | 'signup' | 'external' | null;

export function classifyClick(name: string): ClickKind {
  const n = name.replace(/\s+/g, ' ').trim();
  if (!n) return null;
  if (PURCHASE.test(n)) return 'purchase';
  if (SIGNUP.test(n)) return 'signup';
  if (EXTERNAL.test(n)) return 'external';
  return null;
}

/** The element a click targets: by index, or the element whose centre is nearest to x,y (within 40 px). */
export function clickTarget(snapshot: PageSnapshot | null, args: Record<string, unknown>): PageElement | null {
  if (!snapshot) return null;
  if (typeof args.index === 'number') return snapshot.elements.find((e) => e.index === args.index) ?? null;
  if (typeof args.x !== 'number' || typeof args.y !== 'number') return null;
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
    if (autonomy !== 'full' && !approved) return needsApproval(autonomy, quoted, 'spends money');
    return null;
  }
  if (kind === 'signup' && autonomy !== 'full' && !approved) return needsApproval(autonomy, quoted, 'creates an account');
  if (kind === 'external' && autonomy === 'supervised' && !approved) return needsApproval(autonomy, quoted, 'makes something visible to other people');
  return null;
}

function needsApproval(mode: AutonomyMode, quoted: string, effect: string): ToolOutcome {
  return refuse(
    `Blocked by the "${mode}" autonomy setting: clicking ${quoted} ${effect}. First call ask_owner with kind "approval" describing exactly what you will do and where (include the text you will publish or send; wait_here=true to wait for the answer). Once approved, repeat this click within ${APPROVAL_WINDOW_STEPS} steps.`,
  );
}

function refuse(text: string): ToolOutcome {
  return { ok: false, text, brief: text.split('. ')[0] };
}
