import type { UsageRow } from '../../../../shared/api';
import type { AccountEntry, AiSource, AppSettings, ModelChoice, ModelInfo, ModelRole, ProviderId, ProviderStatus } from '../../../../shared/types';

export const ROLE_TEXT: Record<ModelRole, { label: string; body: string }> = {
  agent: { label: 'Agent', body: 'Drives the browser and does the work. Use your strongest model here.' },
  fast: { label: 'Fast helper', body: 'Quick, cheap calls: summaries, sorting, short drafts.' },
  research: { label: 'Research', body: 'Web searches and longer research reports.' },
  image: { label: 'Images', body: 'Pictures for posts and landing pages.' },
};

/**
 * The model the server would use for `role` without a pin: of the configured providers with a default for the role,
 * the one the server ranks first (ProviderStatus.preference, from GET /api/providers).
 */
export function autoModel(role: ModelRole, providers: readonly ProviderStatus[]): ModelChoice | null {
  let best: { provider: ProviderId; model: string; rank: number } | null = null;
  for (const p of providers) {
    const rank = p.preference?.[role];
    const model = p.defaults[role];
    if (!p.configured || rank === undefined || !model) continue;
    if (!best || rank < best.rank) best = { provider: p.id, model, rank };
  }
  return best ? { provider: best.provider, model: best.model } : null;
}

/**
 * What actually runs for `role`: the pin when its provider has a key, else automatic. `ignoredPin` is true when
 * a pin exists but cannot be used (its provider has no key), so the screen can say so.
 */
export function effectiveModel(
  role: ModelRole,
  pinned: ModelChoice | null | undefined,
  providers: readonly ProviderStatus[],
): { choice: ModelChoice | null; pinned: boolean; ignoredPin: boolean } {
  if (pinned && providers.some((p) => p.id === pinned.provider && p.configured)) {
    return { choice: pinned, pinned: true, ignoredPin: false };
  }
  return { choice: autoModel(role, providers), pinned: false, ignoredPin: Boolean(pinned) };
}

/**
 * The providers as one source sees them. With own keys: as reported. Through Replit: configured when Replit AI is
 * available for the provider, with Replit's defaults and order (the own-key fields are left out of the model choice).
 */
export function providersFor(source: AiSource, providers: readonly ProviderStatus[]): ProviderStatus[] {
  if (source === 'keys') return [...providers];
  return providers.map((p) => ({
    ...p,
    configured: p.replit?.available === true,
    defaults: { ...(p.replit?.defaults ?? {}) },
    preference: { ...(p.replit?.preference ?? {}) },
  }));
}

/** The pins of a source: `models` for own keys, `replitModels` for Replit. */
export function pinsFor(source: AiSource, settings: AppSettings): Partial<Record<ModelRole, ModelChoice>> {
  return (source === 'replit' ? settings.replitModels : settings.models) ?? {};
}

export const SOURCE_TEXT: Record<AiSource, { label: string; billing: string }> = {
  keys: { label: 'Your own API keys', billing: 'Own key' },
  replit: { label: 'Replit credits', billing: 'Replit credits' },
};

/** Select values: '' = automatic, otherwise "provider:model". */
export function encodeChoice(choice: ModelChoice | null | undefined): string {
  return choice ? `${choice.provider}:${choice.model}` : '';
}

const PROVIDERS: readonly ProviderId[] = ['anthropic', 'openai', 'google'];

export function decodeChoice(value: string): ModelChoice | null {
  const at = value.indexOf(':');
  if (at <= 0) return null;
  const provider = value.slice(0, at) as ProviderId;
  const model = value.slice(at + 1);
  return PROVIDERS.includes(provider) && model ? { provider, model } : null;
}

/** Models that fit a role: image models for "image", text/tool models for the rest. */
export function modelsForRole(role: ModelRole, models: readonly ModelInfo[]): ModelInfo[] {
  const fit = models.filter((m) => (role === 'image' ? m.image === true : m.image !== true));
  // Never offer text models for images; for text jobs, an unlabelled catalogue is better than none.
  return fit.length || role === 'image' ? fit : [...models];
}

/** Lenient number parsing for phone keyboards ("12,5", " $8 "); null when it is not a number in [min, max]. */
export function parseAmount(input: string, min: number, max: number): number | null {
  const cleaned = input.trim().replace(/^\$/, '').replace(/\s/g, '').replace(',', '.');
  if (!cleaned || !/^\d*\.?\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

export function parseWholeNumber(input: string, min: number, max: number): number | null {
  const n = parseAmount(input, min, max);
  return n !== null && Number.isInteger(n) ? n : null;
}

/** One entry per non-empty line, trimmed, without duplicates. */
export function parseLines(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const v = line.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

/** "https://www.Facebook.com/login" → "facebook.com"; null when it is not a plausible domain. */
export function normalizeDomain(input: string): string | null {
  const raw = input.trim().toLowerCase();
  if (!raw) return null;
  let host = raw;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/^www\./, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

/** The remote browser address must be a CDP endpoint: ws://, wss://, http:// or https://. */
export function isRemoteBrowserUrl(input: string): boolean {
  const v = input.trim();
  if (!/^(wss?|https?):\/\//i.test(v)) return false;
  try {
    return Boolean(new URL(v).hostname);
  } catch {
    return false;
  }
}

export interface ModelUsage {
  provider: ProviderId;
  model: string;
  /** Who billed these calls: the owner's own key or Replit credits. */
  billing: AiSource;
  /** Jobs the model was used for, biggest spend first ('' = calls recorded without a role). */
  roles: (ModelRole | '')[];
  calls: number;
  tokens: number;
  costUsd: number;
}

/**
 * GET /api/usage rows (one per provider, model, role and billing source) folded into one line per model and billing
 * source, most expensive first.
 */
export function usageByModel(rows: readonly UsageRow[]): ModelUsage[] {
  const map = new Map<string, ModelUsage & { roleCost: Map<ModelRole | '', number> }>();
  for (const r of rows) {
    const billing: AiSource = r.billing === 'replit' ? 'replit' : 'keys';
    const key = `${r.provider}:${r.model}:${billing}`;
    const cost = Number.isFinite(r.costUsd) ? r.costUsd : 0;
    const row = map.get(key) ?? { provider: r.provider, model: r.model, billing, roles: [], calls: 0, tokens: 0, costUsd: 0, roleCost: new Map() };
    row.calls += r.calls;
    row.tokens += r.inputTokens + r.outputTokens;
    row.costUsd += cost;
    row.roleCost.set(r.role, (row.roleCost.get(r.role) ?? 0) + cost);
    map.set(key, row);
  }
  return [...map.values()]
    .map(({ roleCost, ...row }) => ({ ...row, roles: [...roleCost.entries()].sort((a, b) => b[1] - a[1]).map(([role]) => role) }))
    .filter((r) => r.calls > 0 || r.costUsd > 0)
    .sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls);
}

export const ACCOUNT_STATUS_TEXT: Record<AccountEntry['status'], string> = {
  active: 'Signed in',
  needs_login: 'Needs sign-in',
  needs_verification: 'Needs verification',
  blocked: 'Blocked',
};

/** Accounts needing the owner first, then by site. */
export function sortAccounts(list: readonly AccountEntry[]): AccountEntry[] {
  const rank = (a: AccountEntry) => (a.status === 'active' ? 1 : 0);
  return [...list].sort((a, b) => rank(a) - rank(b) || a.site.localeCompare(b.site) || a.label.localeCompare(b.label));
}

/** A clean axis maximum (1, 2, 2.5 or 5 × 10^n) at or above `value`, and its tick step. */
export function niceScale(value: number, ticks = 4): { max: number; step: number } {
  if (!Number.isFinite(value) || value <= 0) return { max: 1, step: 1 / ticks };
  const raw = value / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw - 1e-12) ?? 10 * mag;
  const max = Math.ceil(value / step - 1e-9) * step;
  return { max: Number(max.toPrecision(12)), step: Number(step.toPrecision(12)) };
}
