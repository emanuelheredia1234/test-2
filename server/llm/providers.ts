import type { ModelRole, ProviderId } from '../../shared/types';
import { ANTHROPIC_DEFAULTS, ANTHROPIC_PRICING, createAnthropicProvider } from './anthropic';
import { GOOGLE_DEFAULTS, GOOGLE_PRICING, createGoogleProvider } from './google';
import { OPENAI_DEFAULTS, OPENAI_PRICING, createOpenAIProvider } from './openai';
import type { ProviderPricing } from './pricing';
import type { ProviderFactory } from './types';

/** The three model vendors the owner can plug a key in for. */
export const PROVIDER_LABELS: Record<ProviderId, string> = {
  anthropic: 'Anthropic (Claude)',
  openai: 'OpenAI (GPT)',
  google: 'Google (Gemini)',
};

export const DEFAULT_FACTORIES: Record<ProviderId, ProviderFactory> = {
  anthropic: createAnthropicProvider,
  openai: createOpenAIProvider,
  google: createGoogleProvider,
};

/** Static default model per role, known without a key (shown in the UI before a key is entered). */
export const PROVIDER_DEFAULTS: Record<ProviderId, Partial<Record<ModelRole, string>>> = {
  anthropic: ANTHROPIC_DEFAULTS,
  openai: OPENAI_DEFAULTS,
  google: GOOGLE_DEFAULTS,
};

export const PROVIDER_PRICING: Record<ProviderId, ProviderPricing> = {
  anthropic: ANTHROPIC_PRICING,
  openai: OPENAI_PRICING,
  google: GOOGLE_PRICING,
};

/**
 * Which provider is tried first for a role when the owner has not pinned a model ("auto").
 * The first CONFIGURED provider that has a default for the role wins.
 */
export const ROLE_PREFERENCE: Record<ModelRole, ProviderId[]> = {
  agent: ['anthropic', 'openai', 'google'],
  fast: ['anthropic', 'google', 'openai'],
  research: ['google', 'anthropic', 'openai'],
  image: ['google', 'openai'],
};

/** Where `id` stands in ROLE_PREFERENCE for each role (0 = tried first), as reported in ProviderStatus.preference. */
export function preferenceOf(id: ProviderId): Partial<Record<ModelRole, number>> {
  const out: Partial<Record<ModelRole, number>> = {};
  for (const [role, order] of Object.entries(ROLE_PREFERENCE) as [ModelRole, ProviderId[]][]) {
    const at = order.indexOf(id);
    if (at >= 0) out[role] = at;
  }
  return out;
}
