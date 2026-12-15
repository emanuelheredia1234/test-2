import type { Usage } from './types';

/** USD per 1,000,000 tokens. */
export interface TokenPrice {
  input: number;
  output: number;
  /** Price of input tokens read from the prompt cache. Default: 10% of `input`. */
  cachedInput?: number;
  /** Price of input tokens written to the prompt cache. Default: same as `input`. */
  cacheWrite?: number;
}

/** Price list of one provider. Every adapter exports one (see server/llm/providers.ts). */
export interface ProviderPricing {
  /** Keyed by model-id PREFIX; the longest matching prefix wins ("gpt-5" matches "gpt-5-mini" unless that has its own entry). */
  text: Record<string, TokenPrice>;
  /** Used when no prefix matches. Keep it on the expensive side so the daily budget errs on the safe side. */
  fallback: TokenPrice;
  /** USD per generated image, keyed by model-id prefix. */
  image?: Record<string, number>;
  imageFallback?: number;
  /** Flat USD estimate for one deep-research run when the provider reports no token usage for it. */
  deepResearchFlat?: number;
}

function longestPrefix<T>(table: Record<string, T> | undefined, model: string): T | undefined {
  if (!table) return undefined;
  const id = model.toLowerCase();
  let best: string | null = null;
  for (const prefix of Object.keys(table)) {
    if (id.startsWith(prefix.toLowerCase()) && (best === null || prefix.length > best.length)) best = prefix;
  }
  return best === null ? undefined : table[best];
}

export function priceFor(pricing: ProviderPricing, model: string): TokenPrice {
  return longestPrefix(pricing.text, model) ?? pricing.fallback;
}

/**
 * Estimated cost of one call. `inputTokens` INCLUDES cached and cache-write tokens (see Usage), so the
 * uncached remainder is billed at the normal input price.
 */
export function estimateCost(pricing: ProviderPricing, model: string, usage: Omit<Usage, 'costUsd'>): number {
  const p = priceFor(pricing, model);
  const cached = Math.max(0, usage.cachedInputTokens);
  const written = Math.max(0, usage.cacheWriteTokens);
  const plain = Math.max(0, usage.inputTokens - cached - written);
  const usd =
    (plain * p.input +
      cached * (p.cachedInput ?? p.input * 0.1) +
      written * (p.cacheWrite ?? p.input) +
      Math.max(0, usage.outputTokens) * p.output) /
    1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

export function estimateImageCost(pricing: ProviderPricing, model: string): number {
  return longestPrefix(pricing.image, model) ?? pricing.imageFallback ?? 0.05;
}
