import type { ModelRole } from '../../shared/types';
import type { ProviderPricing } from './pricing';
import { LlmError, type ProviderFactory } from './types';

// PLACEHOLDER: replaced by the real openai adapter. Keep these three export names.

export const OPENAI_DEFAULTS: Partial<Record<ModelRole, string>> = {};

export const OPENAI_PRICING: ProviderPricing = { text: {}, fallback: { input: 10, output: 50 } };

export const createOpenAIProvider: ProviderFactory = () => {
  throw new LlmError('openai', 'unknown', 'The openai adapter is not implemented yet');
};
