import type { CallMeta, JsonSchema } from '../../llm/types';
import { truncate } from '../../util/misc';
import type { AgentTool, ToolContext, ToolOutcome } from '../types';

/** Upper bound for any tool result text (the loop also enforces it). */
export const MAX_RESULT_CHARS = 6000;

/** Identity helper that keeps the argument type of a tool definition. */
export function defineTool<A>(tool: AgentTool<A>): AgentTool<A> {
  return tool;
}

export function ok(text: string, extra: Omit<ToolOutcome, 'ok' | 'text'> = {}): ToolOutcome {
  return { ok: true, text: truncate(text, MAX_RESULT_CHARS), ...extra };
}

export function fail(text: string, extra: Omit<ToolOutcome, 'ok' | 'text'> = {}): ToolOutcome {
  return { ok: false, text: truncate(text, MAX_RESULT_CHARS), ...extra };
}

// ── JSON schema builders (portable subset only: type, description, enum, items, properties, required)

export const str = (description: string, values?: readonly string[]) =>
  values ? { type: 'string', description, enum: [...values] } : { type: 'string', description };
export const int = (description: string) => ({ type: 'integer', description });
export const num = (description: string) => ({ type: 'number', description });
export const bool = (description: string) => ({ type: 'boolean', description });
export const strList = (description: string) => ({ type: 'array', description, items: { type: 'string' } });

export function params(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
  return required.length > 0 ? { type: 'object', properties, required } : { type: 'object', properties };
}

/** The optional `note` every browser tool accepts. */
export const NOTE_PARAM = str('Optional: why you are doing this, in 15 words or fewer. Shown to the owner in the live view.');

// ── context helpers

/** Attribution for brain/research calls made by a tool. */
export function callMeta(ctx: ToolContext): Omit<CallMeta, 'role'> {
  return { campaignId: ctx.campaign.id, runId: ctx.run.id };
}

/** 1-based number of the step currently executing (the loop keeps ctx.run.steps = finished steps). */
export function currentStep(ctx: ToolContext): number {
  return ctx.run.steps + 1;
}

export function clip(text: string, max: number): string {
  return truncate(text, max);
}

export function money(n: number, currency = 'USD'): string {
  const digits = Number.isInteger(n) ? 0 : 2;
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
}

export function shortDate(iso: string | null): string {
  return iso ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : '-';
}

/** Normalised form used to detect duplicates by title. */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
