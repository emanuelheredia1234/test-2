import type { ModelRole } from '../../shared/types';
import type { ProviderPricing } from './pricing';
import { LlmError, type ProviderFactory } from './types';

// PLACEHOLDER: replaced by the real google adapter. Keep these three export names.

export const GOOGLE_DEFAULTS: Partial<Record<ModelRole, string>> = {};

export const GOOGLE_PRICING: ProviderPricing = { text: {}, fallback: { input: 10, output: 50 } };

export const createGoogleProvider: ProviderFactory = () => {
  throw new LlmError('google', 'unknown', 'The google adapter is not implemented yet');
};
