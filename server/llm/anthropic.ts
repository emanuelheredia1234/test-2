import type { ModelRole } from '../../shared/types';
import type { ProviderPricing } from './pricing';
import { LlmError, type ProviderFactory } from './types';

// PLACEHOLDER: replaced by the real anthropic adapter. Keep these three export names.

export const ANTHROPIC_DEFAULTS: Partial<Record<ModelRole, string>> = {};

export const ANTHROPIC_PRICING: ProviderPricing = { text: {}, fallback: { input: 10, output: 50 } };

export const createAnthropicProvider: ProviderFactory = () => {
  throw new LlmError('anthropic', 'unknown', 'The anthropic adapter is not implemented yet');
};
