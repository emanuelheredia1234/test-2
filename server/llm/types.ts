import type { ZodType } from 'zod';
import type { AiCapability, AiSource, AiStatus, ModelChoice, ModelInfo, ModelRole, ProviderId, ProviderStatus } from '../../shared/types';

/**
 * Provider-neutral model interface.
 *
 * DESIGN: every model call is STATELESS and single-turn. We never replay a provider's own assistant turns
 * (thinking blocks, reasoning items, thought signatures); the agent loop rebuilds the prompt from its own
 * step log each step. So an adapter only has to turn one LlmRequest into one provider request and parse
 * text + tool calls + usage out of the answer.
 */

/**
 * JSON Schema for tool parameters. Root must be {type:'object'}. To stay portable across the three vendors use
 * ONLY: type (string | number | integer | boolean | array | object), description, enum, items, properties, required.
 * No anyOf/oneOf/$ref/format/default/minimum/maximum/additionalProperties (adapters add what a vendor needs).
 */
export type JsonSchema = {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
};

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export type Part =
  | { type: 'text'; text: string }
  | { type: 'image'; mime: 'image/jpeg' | 'image/png' | 'image/webp'; /** base64, no data: prefix */ data: string };

export interface ToolCall {
  /** Provider call id when there is one, otherwise a generated id. */
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface Citation {
  url: string;
  title: string;
}

export interface Usage {
  /** All input tokens billed for the call, INCLUDING cached ones. */
  inputTokens: number;
  /** Portion of inputTokens served from the provider's prompt cache. */
  cachedInputTokens: number;
  /** Portion of inputTokens written to the cache (Anthropic bills these at a premium); 0 elsewhere. */
  cacheWriteTokens: number;
  /** Output tokens including reasoning/thinking tokens. */
  outputTokens: number;
  /** Estimated cost in USD from server/llm/pricing.ts. */
  costUsd: number;
}

export const ZERO_USAGE: Usage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0 };

export interface LlmRequest {
  model: string;
  /** Stable instructions; adapters mark them cacheable where the provider supports it. */
  system: string;
  /**
   * Ordered text blocks that only ever GROW BY APPENDING between consecutive calls of the same run
   * (task brief, then one block per finished step). Sent as the first user content, before `parts`.
   * Adapters put a cache breakpoint after the last block so the growing prefix is reused.
   */
  stable?: string[];
  /** The volatile content of this call: current page state, screenshot, the question. */
  parts: Part[];
  tools?: ToolSpec[];
  /**
   * The answer must contain at least one tool call. Adapters force this through the API only where the model
   * accepts it (several current Claude models reject forced tool_choice) and otherwise rely on the prompt;
   * callers must still handle a response without tool calls.
   */
  requireTool?: boolean;
  /** Ask for a single JSON value as the text answer. Not combined with tools. */
  json?: boolean;
  /** Use the provider's built-in web search for this call. Not combined with `tools`. */
  webSearch?: boolean;
  /** Default 4096. */
  maxOutputTokens?: number;
  /** Reasoning effort; adapters map it to the provider's control. Default 'medium'. */
  effort?: 'low' | 'medium' | 'high';
  /** Stable id of the run, for provider-side cache routing. */
  cacheKey?: string;
  signal?: AbortSignal;
}

export type StopReason = 'end' | 'tool_calls' | 'max_tokens' | 'refusal' | 'blocked' | 'other';

export interface LlmResponse {
  /** Visible answer text ('' when the model only called tools). */
  text: string;
  toolCalls: ToolCall[];
  stop: StopReason;
  /** Model that actually answered (can differ from the request after a provider-side fallback). */
  model: string;
  usage: Usage;
  /** Sources when web search was used. */
  citations: Citation[];
}

export interface ImageRequest {
  model: string;
  prompt: string;
  aspectRatio?: '1:1' | '16:9' | '9:16' | '4:3' | '3:4' | '4:5';
  signal?: AbortSignal;
}

export interface ImageResult {
  mime: string;
  data: Buffer;
  model: string;
  usage: Usage;
}

export interface VideoRequest {
  model: string;
  /** A public YouTube URL. */
  url: string;
  question: string;
  signal?: AbortSignal;
}

export interface DeepResearchRequest {
  question: string;
  /** Called with short progress notes while the research runs. */
  onProgress?: (text: string) => void;
  /** Give up after this many minutes (default 20). */
  maxMinutes?: number;
  signal?: AbortSignal;
}

export interface DeepResearchResult {
  report: string;
  citations: Citation[];
  usage: Usage;
  model: string;
}

export type LlmErrorKind =
  | 'auth' // bad/expired key, no access to the model
  | 'rate_limit'
  | 'overloaded' // 5xx / 529 / 503
  | 'invalid_request' // 400: our bug or an unsupported parameter
  | 'context_length'
  | 'network'
  | 'aborted'
  | 'unknown';

/** Optional facts an adapter can attach to an LlmError. */
export interface LlmErrorDetails {
  /**
   * Work the provider already billed before the call failed (a deep-research run that timed out or failed,
   * earlier requests of a multi-request call). The brain records it so the daily budget sees the spend.
   * Token counts may be all zero when the provider reported none; the brain then prices it conservatively.
   */
  billedUsage?: Usage;
  /** Model the billed work ran on, when it differs from the requested one (priced by this id). */
  billedModel?: string;
  /** How long the provider asked us to wait before retrying (Retry-After), in milliseconds. */
  retryAfterMs?: number;
}

/** Every adapter converts SDK errors into this. */
export class LlmError extends Error {
  public readonly billedUsage?: Usage;
  public readonly billedModel?: string;
  public readonly retryAfterMs?: number;
  constructor(
    public readonly provider: ProviderId,
    public readonly kind: LlmErrorKind,
    message: string,
    public readonly status?: number,
    details: LlmErrorDetails = {},
  ) {
    super(message);
    this.name = 'LlmError';
    if (details.billedUsage) this.billedUsage = details.billedUsage;
    if (details.billedModel) this.billedModel = details.billedModel;
    if (details.retryAfterMs !== undefined && Number.isFinite(details.retryAfterMs) && details.retryAfterMs > 0) {
      this.retryAfterMs = details.retryAfterMs;
    }
  }
  /** The same error carrying `details` as well (the originals win where both are set). */
  withDetails(details: LlmErrorDetails): LlmError {
    return new LlmError(this.provider, this.kind, this.message, this.status, {
      billedUsage: this.billedUsage ?? details.billedUsage,
      billedModel: this.billedModel ?? details.billedModel,
      retryAfterMs: this.retryAfterMs ?? details.retryAfterMs,
    });
  }
  get retryable(): boolean {
    return this.kind === 'rate_limit' || this.kind === 'overloaded' || this.kind === 'network';
  }
}

export interface LlmProvider {
  readonly id: ProviderId;
  /**
   * false when the provider's built-in web search cannot be used here (e.g. not offered through a gateway); the
   * brain then routes searches elsewhere. Missing = available.
   */
  readonly webSearch?: boolean;
  /** Optional request features a gateway rejected and that are no longer sent (reported by the self-check). */
  degraded?(): string[];
  call(req: LlmRequest): Promise<LlmResponse>;
  /** Models usable for chat/tool calling (and image models flagged with `image: true`), best first. */
  listModels(): Promise<ModelInfo[]>;
  /** Cheap credential check. Resolves when the key works; throws LlmError('auth') otherwise. */
  validate(): Promise<void>;
  /** Default model id of this provider for each role (see server/llm/defaults.ts). */
  defaults(): Partial<Record<ModelRole, string>>;
  generateImage?(req: ImageRequest): Promise<ImageResult>;
  /** Answer a question about a YouTube video (Gemini). */
  analyzeVideo?(req: VideoRequest): Promise<LlmResponse>;
  /** Long-running multi-source research with a cited report. */
  deepResearch?(req: DeepResearchRequest & { model: string }): Promise<DeepResearchResult>;
}

/**
 * Where an adapter sends its requests instead of the vendor's public API: an API-compatible gateway such as Replit AI
 * Integrations. Optional features the gateway rejects (beta headers, cache markers, ...) are dropped once and not
 * sent again (see server/llm/degrade.ts). Without an endpoint an adapter talks to the vendor exactly as before.
 */
export interface ProviderEndpoint {
  baseUrl: string;
  /** 'replit': Replit's model catalogue and defaults, and only the capabilities Replit documents (server/llm/replit.ts). */
  profile?: 'replit';
  /** Google only: the API version path segment ('' = none). Default ''. */
  apiVersion?: string;
  /** Offer every capability, including ones the profile does not document (the live self-check's --probe). */
  probe?: boolean;
}

export type ProviderFactory = (apiKey: string, endpoint?: ProviderEndpoint) => LlmProvider;

/** Attribution for usage accounting. */
export interface CallMeta {
  role: ModelRole;
  campaignId?: string | null;
  runId?: string | null;
}

export type Capability = AiCapability;

/**
 * The "brain": resolves which provider/model serves a role, enforces the daily budget, records usage,
 * retries transient errors and falls back to another configured provider when one is down or unauthorised.
 */
export interface Brain {
  /**
   * Providers usable through the active source: with own keys, those with a key (stored in the app or supplied by an
   * env secret); with Replit AI, those whose integration is present.
   */
  providers(): Promise<ProviderId[]>;
  status(): Promise<ProviderStatus[]>;
  /** The provider/model `role` resolves to right now, or null when nothing can serve it. */
  resolve(role: ModelRole): Promise<ModelChoice | null>;
  /** Throws BudgetExceededError / NoProviderError / LlmError. `billing` says who paid for the call. */
  call(meta: CallMeta, req: Omit<LlmRequest, 'model'>): Promise<LlmResponse & { provider: ProviderId; billing?: AiSource }>;
  /** Which source (own keys or Replit credits) pays for the AI now, and what that means for each capability. */
  aiStatus(): Promise<AiStatus>;
  /** Text call that must return JSON matching `schema`; validates and retries once with the validation error. */
  json<T>(meta: CallMeta, req: Omit<LlmRequest, 'model' | 'json' | 'tools' | 'requireTool'>, schema: ZodType<T>): Promise<T>;
  can(capability: Capability): Promise<boolean>;
  /** Web search with a synthesised answer and sources, through whichever provider offers native search. */
  search(meta: Omit<CallMeta, 'role'>, query: string, opts?: { signal?: AbortSignal }): Promise<{ answer: string; citations: Citation[] }>;
  image(meta: Omit<CallMeta, 'role'>, req: Omit<ImageRequest, 'model'>): Promise<ImageResult>;
  video(meta: Omit<CallMeta, 'role'>, req: Omit<VideoRequest, 'model'>): Promise<LlmResponse>;
  deepResearch(meta: Omit<CallMeta, 'role'>, req: DeepResearchRequest): Promise<DeepResearchResult>;
  /** Validate and store a key (encrypted). Throws LlmError('auth') when the provider rejects it. */
  setKey(provider: ProviderId, apiKey: string): Promise<ProviderStatus>;
  removeKey(provider: ProviderId): Promise<ProviderStatus>;
  /** Models of the owner's key (default) or, with source 'replit', the models offered through Replit. */
  models(provider: ProviderId, source?: AiSource): Promise<ModelInfo[]>;
  /** Model spend so far in the current UTC day, USD. */
  spentToday(): Promise<number>;
  /** Drop cached clients/model lists after keys or settings changed. */
  invalidate(): void;
}
