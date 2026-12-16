import type { AppSettings, ModelChoice, ModelRole } from '../shared/types';
import { AI_SOURCES, MODEL_ROLES, PROVIDER_IDS } from '../shared/types';
import type { Repos } from './db/repos';
import { clamp, deepMerge, isPlainObject } from './util/misc';

export const DEFAULT_SETTINGS: AppSettings = {
  autonomy: 'full',
  dailyBudgetUsd: 10,
  spendAllowanceUsd: 0,
  maxStepsPerTask: 40,
  idleSeconds: 20,
  effort: 'medium',
  models: {},
  aiSource: null,
  replitModels: {},
  business: { ownerName: '', businessName: '', email: '', phone: '', website: '', address: '', notes: '' },
  blockedDomains: [],
  learning: { enabled: true, everyHours: 24 },
  review: { everyHours: 24 },
  notifyWebhookUrl: null,
  browser: { width: 1280, height: 800, cdpUrl: null },
};

const str = (v: unknown, max: number, fallback = ''): string => (typeof v === 'string' ? v.slice(0, max) : fallback);
const num = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? clamp(v, min, max) : fallback;

/** Coerce arbitrary stored/patched JSON into a valid AppSettings (unknown keys dropped, numbers clamped). */
function sanitizeModels(input: unknown): Partial<Record<ModelRole, ModelChoice>> {
  const models: Partial<Record<ModelRole, ModelChoice>> = {};
  if (isPlainObject(input)) {
    for (const role of MODEL_ROLES) {
      const m = (input as Record<string, any>)[role];
      if (isPlainObject(m) && PROVIDER_IDS.includes(m.provider as any) && typeof m.model === 'string' && m.model.trim()) {
        models[role] = { provider: m.provider as ModelChoice['provider'], model: m.model.trim().slice(0, 120) };
      }
    }
  }
  return models;
}

export function sanitizeSettings(input: unknown): AppSettings {
  const raw = (isPlainObject(input) ? input : {}) as Record<string, any>;
  const d = DEFAULT_SETTINGS;
  const models = sanitizeModels(raw.models);
  const b = isPlainObject(raw.business) ? (raw.business as Record<string, unknown>) : {};
  const br = isPlainObject(raw.browser) ? (raw.browser as Record<string, unknown>) : {};
  const learning = isPlainObject(raw.learning) ? (raw.learning as Record<string, unknown>) : {};
  const review = isPlainObject(raw.review) ? (raw.review as Record<string, unknown>) : {};
  const webhook = str(raw.notifyWebhookUrl, 500).trim();
  const cdp = str(br.cdpUrl, 500).trim();
  return {
    autonomy: ['full', 'balanced', 'supervised'].includes(raw.autonomy) ? raw.autonomy : d.autonomy,
    dailyBudgetUsd: num(raw.dailyBudgetUsd, 0, 10_000, d.dailyBudgetUsd),
    spendAllowanceUsd: num(raw.spendAllowanceUsd, 0, 100_000, d.spendAllowanceUsd),
    maxStepsPerTask: Math.round(num(raw.maxStepsPerTask, 5, 200, d.maxStepsPerTask)),
    idleSeconds: Math.round(num(raw.idleSeconds, 0, 3600, d.idleSeconds)),
    effort: ['low', 'medium', 'high'].includes(raw.effort) ? raw.effort : d.effort,
    models,
    aiSource: AI_SOURCES.includes(raw.aiSource) ? raw.aiSource : null,
    replitModels: sanitizeModels(raw.replitModels),
    business: {
      ownerName: str(b.ownerName, 200),
      businessName: str(b.businessName, 200),
      email: str(b.email, 200),
      phone: str(b.phone, 60),
      website: str(b.website, 300),
      address: str(b.address, 400),
      notes: str(b.notes, 4000),
    },
    blockedDomains: Array.isArray(raw.blockedDomains)
      ? raw.blockedDomains
          .filter((x: unknown): x is string => typeof x === 'string')
          .map((x: string) => x.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
          .filter(Boolean)
          .slice(0, 200)
      : [],
    learning: {
      enabled: typeof learning.enabled === 'boolean' ? learning.enabled : d.learning.enabled,
      everyHours: num(learning.everyHours, 1, 24 * 30, d.learning.everyHours),
    },
    review: { everyHours: num(review.everyHours, 1, 24 * 30, d.review.everyHours) },
    notifyWebhookUrl: /^https:\/\//i.test(webhook) ? webhook : null,
    browser: {
      width: Math.round(num(br.width, 800, 1920, d.browser.width)),
      height: Math.round(num(br.height, 600, 1200, d.browser.height)),
      cdpUrl: /^(wss?|https?):\/\//i.test(cdp) ? cdp : null,
    },
  };
}

export interface SettingsStore {
  get(): Promise<AppSettings>;
  /** Deep-merges `patch` into the current settings, validates and stores the result. */
  update(patch: unknown): Promise<AppSettings>;
  /** Called after every successful update. Returns an unsubscribe function. */
  onChange(fn: (settings: AppSettings) => void): () => void;
}

export function createSettingsStore(repos: Pick<Repos, 'kv'>): SettingsStore {
  let cache: AppSettings | null = null;
  const listeners = new Set<(s: AppSettings) => void>();
  return {
    async get() {
      if (!cache) cache = sanitizeSettings(deepMerge(DEFAULT_SETTINGS, await repos.kv.get<unknown>('settings')));
      return cache;
    },
    async update(patch) {
      const current = await this.get();
      const next = sanitizeSettings(deepMerge(current, patch));
      await repos.kv.set('settings', next);
      cache = next;
      for (const fn of listeners) {
        try {
          fn(next);
        } catch {
          /* listener errors must not break the update */
        }
      }
      return next;
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
