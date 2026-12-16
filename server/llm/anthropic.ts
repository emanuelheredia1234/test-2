import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  CredentialsError,
} from '@anthropic-ai/sdk';
import type {
  BetaContentBlock,
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaStopReason,
  BetaToolUnion,
  BetaUsage,
  MessageCreateParamsNonStreaming,
} from '@anthropic-ai/sdk/resources/beta/messages';
import type { ModelInfo, ModelRole } from '../../shared/types';
import { createLogger } from '../util/log';
import { errorMessage, isPlainObject, truncate } from '../util/misc';
import { createDegrader, type OptionalFeature } from './degrade';
import type { ProviderPricing } from './pricing';
import { REPLIT_CAPABILITIES, REPLIT_DEFAULTS, replitModelInfos, scrubGateway } from './replit';
import { retryAfterFromHeaders } from './retry-after';
import {
  LlmError,
  type Citation,
  type LlmErrorKind,
  type LlmRequest,
  type LlmResponse,
  type LlmProvider,
  type ProviderFactory,
  type StopReason,
  type ToolCall,
  type Usage,
} from './types';

const PROVIDER = 'anthropic';
const REQUEST_TIMEOUT_MS = 5 * 60_000;
/** A long reply needs time: the whole-request deadline grows by this per max_tokens token (~65 tokens/s)... */
const DEADLINE_MS_PER_TOKEN = 15;
/** ...up to this. */
const MAX_REQUEST_DEADLINE_MS = 20 * 60_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
/** Larger outputs stream and collect with finalMessage(), as the SDK reference recommends against HTTP timeouts. */
const STREAM_ABOVE_TOKENS = 8_000;
/** Server-tool turns (web search with dynamic filtering) may pause; each resume is one more request. */
const MAX_PAUSE_RESUMES = 5;
const WEB_SEARCH_MAX_USES = 5;
/**
 * Thinking counts toward max_tokens, and modern models always think (Opus 5.5 cannot turn it off), so the
 * caller's maxOutputTokens (sized for the visible answer) gets this much room on top, by effort.
 */
const THINKING_HEADROOM = { low: 8_000, medium: 20_000, high: 40_000 } as const;
/** Upper bound for max_tokens with thinking headroom: every model with adaptive thinking streams at least 64K. */
const MAX_TOKENS_WITH_THINKING = 64_000;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const EPHEMERAL = { type: 'ephemeral' } as const;
const REQUIRE_TOOL_NUDGE = 'Respond by calling at least one of the available tools.';
const JSON_NUDGE = 'Reply with a single valid JSON value only: no prose before or after it and no Markdown code fences.';

const log = createLogger('llm:anthropic');

export const ANTHROPIC_DEFAULTS: Partial<Record<ModelRole, string>> = {
  agent: 'claude-opus-5-5',
  research: 'claude-opus-5-5',
  fast: 'claude-haiku-5-5',
};

/** USD per MTok, first-party API list prices. `cacheWrite` is the 5-minute write rate (1.25x input). */
export const ANTHROPIC_PRICING: ProviderPricing = {
  text: {
    'claude-fable-5-2': { input: 8, output: 40, cachedInput: 0.2, cacheWrite: 10 },
    'claude-mythos-5-2': { input: 8, output: 40, cachedInput: 0.2, cacheWrite: 10 },
    'claude-fable-5-1': { input: 10, output: 50, cachedInput: 0.25, cacheWrite: 12.5 },
    'claude-mythos-5-1': { input: 10, output: 50, cachedInput: 0.25, cacheWrite: 12.5 },
    'claude-fable-5': { input: 10, output: 50, cachedInput: 1, cacheWrite: 12.5 },
    'claude-mythos-5': { input: 10, output: 50, cachedInput: 1, cacheWrite: 12.5 },
    'claude-opus-5-5': { input: 4, output: 20, cachedInput: 0.2, cacheWrite: 5 },
    'claude-opus-5': { input: 5, output: 25, cachedInput: 0.5, cacheWrite: 6.25 },
    'claude-opus-4': { input: 5, output: 25, cachedInput: 0.5, cacheWrite: 6.25 },
    // Opus 4.1 (retired, still on Replit's list) kept its launch price.
    'claude-opus-4-1': { input: 15, output: 75, cachedInput: 1.5, cacheWrite: 18.75 },
    'claude-sonnet-5-5': { input: 2, output: 10, cachedInput: 0.1, cacheWrite: 2.5 },
    'claude-sonnet-5': { input: 2, output: 10, cachedInput: 0.2, cacheWrite: 2.5 },
    'claude-sonnet-4': { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75 },
    // Up to 100K-token prompts; longer prompts cost 5x (not expressible in ProviderPricing).
    'claude-haiku-5-5': { input: 0.1, output: 0.5, cachedInput: 0.01, cacheWrite: 0.125 },
    'claude-haiku-4-5': { input: 1, output: 5, cachedInput: 0.1, cacheWrite: 1.25 },
  },
  fallback: { input: 10, output: 50, cachedInput: 1, cacheWrite: 12.5 },
};

type Line = 'opus' | 'sonnet' | 'haiku' | 'fable' | 'mythos';
interface Family {
  line: Line;
  /** major * 100 + minor, so 4.6 → 406 and 5 → 500. */
  version: number;
}

const MODEL_ID = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?=-|$)/;

function familyOf(model: string): Family | null {
  const m = MODEL_ID.exec(model.trim().toLowerCase());
  if (!m) return null;
  return { line: m[1] as Line, version: Number(m[2]) * 100 + Number(m[3] ?? 0) };
}

/** Claude 4.6 and later: adaptive thinking, output_config.effort and the dynamic-filtering web search tool. */
function isModern(f: Family | null): boolean {
  if (!f) return false;
  if (f.line === 'fable' || f.line === 'mythos') return true;
  return f.line === 'haiku' ? f.version >= 505 : f.version >= 406;
}

/** Models that accept server-side refusal fallbacks (`fallbacks: 'default'`); Haiku has none. */
function supportsFallbacks(f: Family | null): boolean {
  if (!f) return false;
  switch (f.line) {
    case 'fable':
      return true;
    case 'mythos':
      return f.version >= 501;
    case 'opus':
      return f.version >= 500;
    case 'sonnet':
      return f.version >= 505;
    case 'haiku':
      return false;
  }
}

function userContent(req: LlmRequest): BetaContentBlockParam[] {
  const content: BetaContentBlockParam[] = [];
  const stable = (req.stable ?? []).filter((text) => text.trim() !== '');
  stable.forEach((text, i) =>
    content.push(i === stable.length - 1 ? { type: 'text', text, cache_control: EPHEMERAL } : { type: 'text', text }),
  );
  for (const part of req.parts) {
    if (part.type === 'text') {
      if (part.text.trim() !== '') content.push({ type: 'text', text: part.text });
    } else if (part.data !== '') {
      content.push({ type: 'image', source: { type: 'base64', media_type: part.mime, data: part.data } });
    }
  }
  // Instructions that vary per call go last so they never break the cached prefix.
  const nudges: string[] = [];
  if (req.requireTool && req.tools?.length) nudges.push(REQUIRE_TOOL_NUDGE);
  if (req.json) nudges.push(JSON_NUDGE);
  if (nudges.length) content.push({ type: 'text', text: nudges.join('\n') });
  if (!content.length) throw new LlmError(PROVIDER, 'invalid_request', 'The request has no content to send');
  return content;
}

function buildParams(req: LlmRequest): MessageCreateParamsNonStreaming {
  const family = familyOf(req.model);
  const modern = isModern(family);
  const requested = req.maxOutputTokens;
  const answerTokens = requested && Number.isFinite(requested) && requested >= 1 ? Math.floor(requested) : DEFAULT_MAX_OUTPUT_TOKENS;
  const effort = req.effort ?? 'medium';
  const maxTokens = modern
    ? Math.max(answerTokens, Math.min(MAX_TOKENS_WITH_THINKING, answerTokens + THINKING_HEADROOM[effort]))
    : answerTokens;
  const params: MessageCreateParamsNonStreaming = {
    model: req.model,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: userContent(req) }],
  };
  if (req.system.trim() !== '') params.system = [{ type: 'text', text: req.system, cache_control: EPHEMERAL }];
  const tools: BetaToolUnion[] = (req.tools ?? []).map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  if (req.webSearch) {
    tools.push(
      modern
        ? { type: 'web_search_20260318', name: 'web_search', max_uses: WEB_SEARCH_MAX_USES }
        : { type: 'web_search_20250305', name: 'web_search', max_uses: WEB_SEARCH_MAX_USES },
    );
  }
  if (tools.length) params.tools = tools;
  // Several current models reject a forced tool_choice; `requireTool` is carried by the prompt nudge instead.
  if (req.tools?.length) params.tool_choice = { type: 'auto' };
  if (modern) {
    params.thinking = { type: 'adaptive' };
    params.output_config = { effort };
  }
  if (supportsFallbacks(family)) {
    params.betas = [FALLBACK_BETA];
    params.fallbacks = 'default';
  }
  return params;
}

async function send(client: Anthropic, params: MessageCreateParamsNonStreaming, signal: AbortSignal | undefined, mayStream = true): Promise<BetaMessage> {
  // The SDK timeout bounds a stream only until its headers arrive; this deadline covers the whole request.
  const deadline = new AbortController();
  const deadlineMs = Math.min(MAX_REQUEST_DEADLINE_MS, Math.max(REQUEST_TIMEOUT_MS, params.max_tokens * DEADLINE_MS_PER_TOKEN));
  const timer = setTimeout(() => deadline.abort(), deadlineMs);
  const options = { signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal };
  try {
    if (mayStream && params.max_tokens > STREAM_ABOVE_TOKENS) return await client.beta.messages.stream(params, options).finalMessage();
    return await client.beta.messages.create(params, options);
  } catch (err) {
    throw toLlmError(err, signal, deadline.signal.aborted ? deadlineMs : undefined);
  } finally {
    clearTimeout(timer);
  }
}

type TokenCounts = Pick<BetaUsage, 'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens'>;

function usageOf(usage: BetaUsage): Usage {
  // After a refusal fallback, top-level usage covers only the serving attempt; iterations list every billed attempt.
  const iterations = usage.iterations ?? [];
  const attempts: TokenCounts[] = iterations.some((it) => it.type === 'fallback_message')
    ? iterations.filter((it) => it.type === 'message' || it.type === 'fallback_message')
    : [usage];
  const total: Usage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0 };
  for (const a of attempts) {
    const read = a.cache_read_input_tokens ?? 0;
    const written = a.cache_creation_input_tokens ?? 0;
    total.inputTokens += a.input_tokens + read + written;
    total.cachedInputTokens += read;
    total.cacheWriteTokens += written;
    total.outputTokens += a.output_tokens;
  }
  return total;
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costUsd: 0,
  };
}

function isHttpUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

function citationsOf(blocks: BetaContentBlock[]): Citation[] {
  const seen = new Map<string, Citation>();
  const add = (url: string, title: string | null | undefined) => {
    if (seen.has(url) || !isHttpUrl(url)) return;
    seen.set(url, { url, title: title?.trim() || url });
  };
  for (const b of blocks) {
    if (b.type !== 'text') continue;
    for (const c of b.citations ?? []) if (c.type === 'web_search_result_location') add(c.url, c.title);
  }
  if (seen.size === 0) {
    // No inline citations (e.g. the answer only summarised): fall back to the results the search returned.
    for (const b of blocks) {
      if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) for (const r of b.content) add(r.url, r.title);
    }
  }
  return [...seen.values()];
}

function stopOf(reason: BetaStopReason | null, toolCalls: number): StopReason {
  switch (reason) {
    case 'tool_use':
      return toolCalls ? 'tool_calls' : 'other';
    case 'end_turn':
    case 'stop_sequence':
      return 'end';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

function parseResponse(blocks: BetaContentBlock[], last: BetaMessage, usage: Usage): LlmResponse {
  const base = { model: last.model, usage };
  if (last.stop_reason === 'refusal') {
    // Partial output of a declined turn is discarded and its tool calls must never run.
    log.warn(`${last.model} declined the request (${last.stop_details?.category ?? 'no category'})`);
    return { ...base, text: '', toolCalls: [], stop: 'refusal', citations: [] };
  }
  // Before the last fallback boundary only text counts: it is the continuation context the fallback model
  // carried on from; tool calls and other blocks there came from the model that declined.
  const boundary = blocks.map((b) => b.type).lastIndexOf('fallback');
  let text = '';
  let afterText = false;
  const toolCalls: ToolCall[] = [];
  blocks.forEach((b, i) => {
    if (b.type === 'text') {
      text += text && !afterText ? `\n\n${b.text}` : b.text;
      afterText = true;
    } else if (i > boundary) {
      afterText = false;
      if (b.type === 'tool_use') toolCalls.push({ id: b.id, name: b.name, args: isPlainObject(b.input) ? b.input : {} });
    }
  });
  // A tool call cut off by max_tokens has incomplete arguments.
  if (last.stop_reason === 'max_tokens' && blocks.at(-1)?.type === 'tool_use') toolCalls.pop();
  return { ...base, text: text.trim(), toolCalls, stop: stopOf(last.stop_reason, toolCalls.length), citations: citationsOf(blocks) };
}

/** Status for errors that carry only an error type (errors sent inside a stream have no HTTP status). */
const STATUS_BY_TYPE: Record<string, number> = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  timeout_error: 504,
  overloaded_error: 529,
};

/** `error.details.error_code` of the 429 sent once the usage tier's monthly spend cap is reached. */
const SPEND_LIMIT_CODE = 'enforced_spend_limit_reached';

// The API has no error code for an over-long prompt, so the 400 message is the only signal.
const CONTEXT_LENGTH = /prompt is too long|context (window|length)|too many (input )?tokens|exceeds? the (model's )?maximum/i;

function kindFor(status: number | undefined, detail: string): LlmErrorKind {
  if (status === undefined) return 'unknown';
  if (status === 401 || status === 402 || status === 403) return 'auth';
  if (status === 408 || status === 499) return 'network';
  if (status === 413) return 'context_length';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'overloaded';
  if (status === 400 && CONTEXT_LENGTH.test(detail)) return 'context_length';
  return 'invalid_request';
}

function toLlmError(err: unknown, signal?: AbortSignal, timedOutAfterMs?: number): LlmError {
  const timedOut = timedOutAfterMs !== undefined;
  if (err instanceof LlmError) return err;
  if (signal?.aborted || (err instanceof APIUserAbortError && !timedOut)) {
    return new LlmError(PROVIDER, 'aborted', 'The Anthropic request was cancelled');
  }
  if (timedOut || err instanceof APIConnectionTimeoutError) {
    const minutes = Math.round((timedOutAfterMs ?? REQUEST_TIMEOUT_MS) / 60_000);
    return new LlmError(PROVIDER, 'network', `The Anthropic API did not answer within ${minutes} minutes`);
  }
  if (err instanceof APIConnectionError) {
    return new LlmError(PROVIDER, 'network', `Could not reach the Anthropic API: ${truncate(errorMessage(err.cause ?? err), 300)}`);
  }
  if (err instanceof APIError) {
    const status = err.status ?? (err.type ? STATUS_BY_TYPE[err.type] : undefined);
    const detail = truncate(err.apiMessage ?? err.message, 500);
    // A 429 with this code is the usage tier's monthly spend cap, not a rate limit: requests keep failing until
    // access resumes, so retrying (and hammering the API) is pointless. Treat it like a billing failure.
    if (err.errorCode === SPEND_LIMIT_CODE) {
      return new LlmError(PROVIDER, 'auth', `Anthropic API ${status ?? 429} (monthly spend limit reached: raise the limit or wait for it to reset): ${detail}`, status);
    }
    const label = status === 402 ? ' (billing: check the account credit)' : '';
    const kind = kindFor(status, detail);
    const retryAfterMs = kind === 'rate_limit' || kind === 'overloaded' ? retryAfterFromHeaders(err.headers) : undefined;
    return new LlmError(PROVIDER, kind, `Anthropic API ${status ?? 'error'}${label}: ${detail}`, status, { retryAfterMs });
  }
  if (err instanceof CredentialsError) return new LlmError(PROVIDER, 'auth', `Anthropic credentials: ${truncate(err.message, 300)}`);
  if (err instanceof TypeError) return new LlmError(PROVIDER, 'network', `Could not reach the Anthropic API: ${truncate(err.message, 300)}`);
  return new LlmError(PROVIDER, 'unknown', `Anthropic request failed: ${truncate(errorMessage(err), 500)}`);
}

// ───────────────────────────────────────────────────────────── gateway (Replit AI Integrations)

type Params = MessageCreateParamsNonStreaming;
const DYNAMIC_SEARCH = 'web_search_20260318';

function hasCacheControl(p: Params): boolean {
  return JSON.stringify([p.system ?? null, p.messages]).includes('"cache_control"');
}

function withoutCacheControl(p: Params): Params {
  const clean = <T>(blocks: T): T =>
    (Array.isArray(blocks) ? blocks.map((b: unknown) => (isPlainObject(b) && 'cache_control' in b ? (({ cache_control: _, ...rest }) => rest)(b) : b)) : blocks) as T;
  const out: Params = { ...p, messages: p.messages.map((m) => ({ ...m, content: clean(m.content) }) as BetaMessageParam) };
  if (p.system !== undefined) out.system = clean(p.system);
  return out;
}

/** Optional parts of a request that a gateway may not accept (see server/llm/degrade.ts). */
const GATEWAY_FEATURES: OptionalFeature<Params>[] = [
  {
    id: 'fallbacks',
    label: 'the server-side fallback beta',
    present: (p) => Boolean(p.betas?.length || p.fallbacks),
    strip: ({ betas: _b, fallbacks: _f, ...rest }) => rest,
    blame: /\bbetas?\b|anthropic-beta|\bfallbacks?\b/i,
  },
  { id: 'cache', label: 'prompt-cache markers', present: hasCacheControl, strip: withoutCacheControl, blame: /cache_control|prompt.?cach/i },
  {
    id: 'search-tool',
    label: 'the dynamic-filtering web search tool',
    present: (p) => Boolean(p.tools?.some((t) => 'type' in t && t.type === DYNAMIC_SEARCH)),
    strip: (p) => ({
      ...p,
      tools: p.tools?.map((t): BetaToolUnion => ('type' in t && t.type === DYNAMIC_SEARCH ? { type: 'web_search_20250305', name: 'web_search', max_uses: WEB_SEARCH_MAX_USES } : t)),
    }),
    blame: new RegExp(DYNAMIC_SEARCH, 'i'),
  },
  { id: 'effort', label: 'the effort setting', present: (p) => p.output_config !== undefined, strip: ({ output_config: _, ...rest }) => rest, blame: /output_config|\beffort\b/i },
  { id: 'thinking', label: 'the thinking setting', present: (p) => p.thinking !== undefined, strip: ({ thinking: _, ...rest }) => rest, blame: /\bthinking\b/i },
];

/** A gateway that cannot stream: a 4xx that mentions streaming, or a body the SDK could not read as a stream. */
function streamRejected(err: LlmError): boolean {
  if (err.kind === 'invalid_request') return /stream/i.test(err.message);
  return err.kind === 'unknown' && /stream|event|\bSSE\b|JSON/i.test(err.message);
}

export const createAnthropicProvider: ProviderFactory = (apiKey, endpoint) => {
  const key = apiKey.trim();
  if (!key) throw new LlmError(PROVIDER, 'auth', 'No Anthropic API key was provided');
  // Retries belong to the brain (one retry policy across providers), so the SDK must not add its own.
  const client = endpoint
    ? new Anthropic({ apiKey: key, baseURL: endpoint.baseUrl, timeout: REQUEST_TIMEOUT_MS, maxRetries: 0 })
    : new Anthropic({ apiKey: key, timeout: REQUEST_TIMEOUT_MS, maxRetries: 0 });
  const replit = endpoint?.profile === 'replit';
  const scrub = (m: string) => scrubGateway(m, endpoint ? { apiKey: key, baseUrl: endpoint.baseUrl } : null);
  const gateway = endpoint ? createDegrader(PROVIDER, GATEWAY_FEATURES, log, scrub) : null;
  /** Gateway facts learned at run time (no streaming, no model listing), for the self-check. */
  const notes = new Set<string>();
  let streaming = true;

  async function viaGateway(params: Params, signal: AbortSignal | undefined): Promise<BetaMessage> {
    if (!streaming || params.max_tokens <= STREAM_ABOVE_TOKENS) return send(client, params, signal, false);
    try {
      return await send(client, params, signal);
    } catch (err) {
      if (!(err instanceof LlmError) || !streamRejected(err)) throw err;
      // The gateway said so itself: remembered at once, even if the complete request then fails for another reason.
      streaming = false;
      notes.add('streaming');
      log.warn(`the gateway did not stream (${truncate(scrub(err.message), 300)}); sending complete requests from now on`);
      return send(client, params, signal, false);
    }
  }

  const dispatch = (params: Params, signal: AbortSignal | undefined): Promise<BetaMessage> =>
    gateway ? gateway.send(params, (p) => viaGateway(p, signal)) : send(client, params, signal);

  async function call(req: LlmRequest): Promise<LlmResponse> {
    const params = buildParams(req);
    let message = await dispatch(params, req.signal);
    const blocks = [...message.content];
    let usage = usageOf(message.usage);
    const history: BetaMessageParam[] = [...params.messages];
    let container: string | undefined;
    for (let resumes = 0; message.stop_reason === 'pause_turn'; resumes++) {
      if (resumes >= MAX_PAUSE_RESUMES) {
        log.warn(`${req.model} still paused after ${MAX_PAUSE_RESUMES} resumes; returning the partial answer`);
        break;
      }
      // Resume the paused server-tool turn: every paused response goes back unchanged as its own assistant
      // message, and the last container id is kept even when a later response carries none.
      history.push({ role: 'assistant', content: message.content });
      if (message.container?.id) container = message.container.id;
      const resume: MessageCreateParamsNonStreaming = { ...params, messages: [...history] };
      if (container) resume.container = container;
      try {
        message = await dispatch(resume, req.signal);
      } catch (err) {
        // The earlier requests of this call were billed: hand their usage to the brain with the error.
        throw toLlmError(err, req.signal).withDetails({ billedUsage: usage, billedModel: message.model });
      }
      blocks.push(...message.content);
      usage = addUsage(usage, usageOf(message.usage));
    }
    return parseResponse(blocks, message, usage);
  }

  async function listModels(): Promise<ModelInfo[]> {
    const active: ModelInfo[] = [];
    const deprecated: ModelInfo[] = [];
    try {
      // The API lists newest first and leaves retired models out unless asked.
      for await (const m of client.models.list({ limit: 100 })) {
        if (m.lifecycle === 'retired') continue;
        const name = m.display_name || m.id;
        const info: ModelInfo = {
          id: m.id,
          label: m.lifecycle === 'deprecated' ? `${name} (deprecated)` : name,
          provider: PROVIDER,
          vision: m.capabilities?.image_input.supported ?? true,
          tools: true,
          contextWindow: m.max_input_tokens ?? null,
        };
        (m.lifecycle === 'deprecated' ? deprecated : active).push(info);
      }
    } catch (err) {
      const e = toLlmError(err);
      if (!replit || e.kind === 'aborted') throw e;
      // Model listing through Replit is not documented: fall back to the models Replit publishes.
      if (!notes.has('model listing')) log.warn(`the gateway did not list models (${truncate(scrub(e.message), 300)}); using Replit's published list`);
      notes.add('model listing');
      return replitModelInfos(PROVIDER);
    }
    return [...active, ...deprecated];
  }

  async function validate(): Promise<void> {
    try {
      await client.models.list({ limit: 1 });
    } catch (err) {
      throw toLlmError(err);
    }
  }

  const provider: LlmProvider = {
    id: PROVIDER,
    call,
    listModels,
    validate,
    defaults: () => ({ ...(replit ? REPLIT_DEFAULTS.anthropic : ANTHROPIC_DEFAULTS) }),
  };
  if (!endpoint) return provider;
  return {
    ...provider,
    webSearch: !replit || endpoint.probe === true || REPLIT_CAPABILITIES.anthropic.includes('search'),
    degraded: () => [...(gateway?.dropped() ?? []), ...notes],
  };
};
