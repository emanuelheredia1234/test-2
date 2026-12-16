import type { AppState, AuthState } from '../../../shared/types';

export type SetupStep = 'password' | 'keys' | 'product' | 'business';
export const SETUP_STEPS: readonly SetupStep[] = ['password', 'keys', 'product', 'business'];
export const SETUP_SKIPPED_KEY = 'rm.setup.skipped';

/** The owner has an AI to think with: an own key, or Replit AI explicitly chosen (and available). */
export function hasAiSetUp(state: AppState): boolean {
  if (state.ai?.chosen === 'replit') return state.ai.replit.available;
  return state.providers.some((p) => p.configured);
}

/**
 * Which first-run step the owner still has to complete, or null when the app is set up. Derived from server
 * state so it resumes correctly on another device: no password → password; no AI (no key, and Replit AI not
 * chosen) → keys; no product → product; a product that was never started (every campaign still a draft) →
 * business + Start.
 */
export function pendingSetupStep(auth: AuthState, state: AppState | null, skippedStart = false): SetupStep | null {
  if (!auth.configured) return 'password';
  if (!state) return null;
  if (!hasAiSetUp(state)) return 'keys';
  if (state.campaigns.length === 0) return 'product';
  if (!skippedStart && state.campaigns.every((c) => c.status === 'draft')) return 'business';
  return null;
}
