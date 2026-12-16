import type { AiCapability, ModelInfo, ModelRole, ProviderId } from '../../shared/types';

/**
 * Replit AI Integrations: Replit-managed access to Anthropic, OpenAI and Google models from inside a Replit App,
 * billed to the owner's Replit credits at the providers' public prices. No key of the owner's is involved: Replit
 * puts an access token and the address of its gateway in the app's environment, one pair per approved provider.
 *
 * EVERYTHING REPLIT-SPECIFIC LIVES IN THIS FILE: the environment names, the model catalogue, the defaults, the
 * capabilities and how the SDKs reach the gateway. When the live self-check (`npm run doctor -- --live`) shows that
 * the gateway behaves differently, adjust the constants here.
 *
 * What is documented (docs.replit.com, Replit AI Integrations, 2 October 2026): the model lists below; OpenAI chat
 * completions, responses and image generation; Anthropic Messages and web search; Google text and image generation.
 * NOT documented: the exact environment names, streaming, prompt caching, beta headers, model listing, video input,
 * Google Search grounding, OpenAI's web search tool and long-running (background / Interactions API) research.
 */

/** The integration's credentials for one provider. Both values are secrets: never log or return them. */
export interface ReplitEndpoint {
  /** Access token (believed to be a placeholder the gateway replaces with Replit's own key). */
  apiKey: string;
  /** Gateway address (believed to be local to the app's container, e.g. http://localhost:1106/modelfarm/openai). */
  baseUrl: string;
}

/** Provider spellings in the variable names, first match wins (Replit Agent is believed to write GEMINI for Google). */
const PROVIDER_NAMES: Record<ProviderId, string[]> = {
  anthropic: ['ANTHROPIC', 'CLAUDE'],
  openai: ['OPENAI'],
  google: ['GEMINI', 'GOOGLE', 'GOOGLE_GENAI', 'GOOGLE_GEMINI'],
};
const PREFIXES = ['AI_INTEGRATIONS_', 'REPLIT_AI_INTEGRATIONS_', 'REPLIT_AI_'];
const KEY_SUFFIXES = ['API_KEY', 'APIKEY', 'KEY', 'TOKEN'];
const URL_SUFFIXES = ['BASE_URL', 'BASEURL', 'API_BASE_URL', 'API_BASE', 'URL', 'ENDPOINT'];

function value(env: NodeJS.ProcessEnv, name: string): string | null {
  const v = env[name]?.trim();
  return v ? v : null;
}

function first(env: NodeJS.ProcessEnv, stem: string, suffixes: string[]): string | null {
  for (const suffix of suffixes) {
    const v = value(env, `${stem}_${suffix}`);
    if (v) return v;
  }
  return null;
}

function isHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Providers whose integration is present: both the token and a valid http(s) gateway address under one spelling
 * (AI_INTEGRATIONS_OPENAI_API_KEY + AI_INTEGRATIONS_OPENAI_BASE_URL, ...). A token without an address (or the
 * reverse) does not count.
 */
export function detectReplitAi(env: NodeJS.ProcessEnv = process.env): Partial<Record<ProviderId, ReplitEndpoint>> {
  const out: Partial<Record<ProviderId, ReplitEndpoint>> = {};
  for (const id of Object.keys(PROVIDER_NAMES) as ProviderId[]) {
    search: for (const prefix of PREFIXES) {
      for (const name of PROVIDER_NAMES[id]) {
        const stem = `${prefix}${name}`;
        const apiKey = first(env, stem, KEY_SUFFIXES);
        const baseUrl = first(env, stem, URL_SUFFIXES);
        if (apiKey && baseUrl && isHttpUrl(baseUrl)) {
          out[id] = { apiKey, baseUrl: baseUrl.replace(/\/+$/, '') };
          break search;
        }
      }
    }
  }
  return out;
}

/**
 * Models Replit lists (2 October 2026; the page says the list "refreshes periodically"). Claude Sonnet 4.5 and
 * Opus 4.1 are listed too but Anthropic retired them (30 November and 5 August 2026), so they are left out.
 */
export const REPLIT_MODELS: Record<ProviderId, { text: string[]; image: string[] }> = {
  anthropic: {
    text: ['claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-4-5'],
    image: [],
  },
  openai: {
    text: [
      'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
      'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4o', 'gpt-4o-mini', 'o4-mini', 'o3', 'o3-mini',
    ],
    image: ['gpt-image-2', 'gpt-image-1'],
  },
  google: {
    text: [
      'gemini-3.7-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite',
      'gemini-3-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-pro', 'gemini-2.5-flash',
    ],
    image: ['gemini-3-pro-image', 'gemini-3-pro-image-preview', 'gemini-2.5-flash-image'],
  },
};

/** The strongest listed model per role (and the smallest for `fast`). */
export const REPLIT_DEFAULTS: Record<ProviderId, Partial<Record<ModelRole, string>>> = {
  anthropic: { agent: 'claude-opus-5', research: 'claude-opus-5', fast: 'claude-haiku-4-5' },
  // GPT-6 Astra is the strongest listed GPT ("near-Astra performance" is how OpenAI describes GPT-6.1 Sol).
  openai: { agent: 'gpt-6-astra', research: 'gpt-6-astra', fast: 'gpt-6-luna', image: 'gpt-image-2' },
  google: { agent: 'gemini-3.1-pro-preview', research: 'gemini-3.1-pro-preview', fast: 'gemini-3.7-flash', image: 'gemini-3-pro-image' },
};

/**
 * Optional capabilities each provider offers through Replit: only what Replit documents. Everything else is "not
 * offered" until `npm run doctor -- --live --probe` shows it works; then add it here.
 */
export const REPLIT_CAPABILITIES: Record<ProviderId, AiCapability[]> = {
  anthropic: ['search'], // "the Messages API and interactions with web search"
  openai: ['image'], // image generation is documented; the web search tool and background research are not
  google: ['image'], // "text and image generation"; Google Search grounding, YouTube input and Deep Research are not
};

/**
 * Automatic choice per role in Replit mode (the own-key order is ROLE_PREFERENCE in providers.ts). Research starts
 * with Anthropic because its web search is the only one Replit documents.
 */
export const REPLIT_ROLE_PREFERENCE: Record<ModelRole, ProviderId[]> = {
  agent: ['anthropic', 'openai', 'google'],
  fast: ['anthropic', 'google', 'openai'],
  research: ['anthropic', 'google', 'openai'],
  image: ['google', 'openai'],
};

/** How the SDKs reach the gateway (believed shape; change here if the live check shows otherwise). */
export const REPLIT_GATEWAY = {
  /** Google: the gateway path carries no API version segment (GoogleGenAI httpOptions.apiVersion). */
  googleApiVersion: '',
};

/** The model is in Replit's catalogue for this provider. */
export function isReplitModel(provider: ProviderId, model: string): boolean {
  const id = model.trim().toLowerCase();
  const c = REPLIT_MODELS[provider];
  return c.text.includes(id) || c.image.includes(id);
}

/** The catalogue as a model list (used when the gateway does not list models itself). */
export function replitModelInfos(provider: ProviderId): ModelInfo[] {
  const { text, image } = REPLIT_MODELS[provider];
  return [
    ...text.map((id): ModelInfo => ({ id, label: id, provider, vision: true, tools: true, contextWindow: null })),
    ...image.map((id): ModelInfo => ({ id, label: id, provider, image: true, contextWindow: null })),
  ];
}

/** Where `id` stands per role in Replit mode, as reported in ReplitProviderStatus.preference. */
export function replitPreferenceOf(id: ProviderId): Partial<Record<ModelRole, number>> {
  const out: Partial<Record<ModelRole, number>> = {};
  for (const [role, order] of Object.entries(REPLIT_ROLE_PREFERENCE) as [ModelRole, ProviderId[]][]) {
    const at = order.indexOf(id);
    if (at >= 0) out[role] = at;
  }
  return out;
}

/**
 * Removes the integration's credentials and any network address from a message (vendor or SDK error text can
 * contain the gateway URL, or host:port of a refused connection).
 */
export function scrubGateway(message: string, endpoint?: ReplitEndpoint | null): string {
  let out = message;
  if (endpoint) {
    const secrets = [endpoint.apiKey, endpoint.baseUrl];
    try {
      const url = new URL(endpoint.baseUrl);
      secrets.push(url.host, url.origin);
    } catch {
      /* not a URL: nothing more to remove */
    }
    for (const s of secrets.filter((x) => x && x.length >= 4).sort((a, b) => b.length - a.length)) out = out.replaceAll(s, '[gateway]');
  }
  return out
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>)\]]+/gi, '[address]')
    .replace(/\b(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\])(?::\d{2,5})\b/gi, '[address]');
}
