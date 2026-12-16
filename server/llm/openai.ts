import OpenAI, { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from 'openai';
import type {
  FunctionTool,
  Response as OpenAIResponse,
  ResponseCreateParamsNonStreaming,
  ResponseIncludable,
  ResponseInputContent,
  ResponseInputItem,
  ResponseInputText,
  ResponseOutputItem,
  ResponseUsage,
  Tool,
} from 'openai/resources/responses/responses';
import type {
  ChatCompletion,
  ChatCompletionContentPart,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type { ImageGenerateParamsNonStreaming } from 'openai/resources/images';
import type { ModelInfo, ModelRole } from '../../shared/types';
import { createLogger } from '../util/log';
import { errorMessage, hostOf, isAbortError, isPlainObject, newId, sleep, truncate } from '../util/misc';
import { createDegrader, type OptionalFeature } from './degrade';
import type { ProviderPricing } from './pricing';
import { REPLIT_CAPABILITIES, REPLIT_DEFAULTS, replitModelInfos, scrubGateway } from './replit';
import { retryAfterFromHeaders } from './retry-after';
import {
  LlmError,
  type Citation,
  type DeepResearchRequest,
  type DeepResearchResult,
  type ImageRequest,
  type ImageResult,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type ProviderFactory,
  type StopReason,
  type ToolCall,
  type ToolSpec,
  type Usage,
} from './types';

const log = createLogger('llm:openai');

/** Defaults from the OpenAI model docs (2026-12): flagship for agent/research, the most efficient GPT-6 for fast. */
export const OPENAI_DEFAULTS: Partial<Record<ModelRole, string>> = {
  agent: 'gpt-6.3-astra',
  research: 'gpt-6.3-astra',
  fast: 'gpt-6-luna',
  image: 'gpt-image-2.6-sunburst',
};

/** Standard tier, short-context (<= 272K) prices per 1M tokens; cacheWrite is the 30-minute write rate. */
export const OPENAI_PRICING: ProviderPricing = {
  text: {
    'gpt-6': { input: 10, output: 50, cachedInput: 1, cacheWrite: 12.5 },
    'gpt-6.3-astra': { input: 8, output: 40, cachedInput: 0.4, cacheWrite: 10 },
    'gpt-6.2-astra': { input: 8, output: 40, cachedInput: 0.4, cacheWrite: 10 },
    'gpt-6.2-sol': { input: 2, output: 10, cachedInput: 0.1, cacheWrite: 2.5 },
    'gpt-6.1-sol': { input: 2, output: 10, cachedInput: 0.1, cacheWrite: 2.5 },
    'gpt-6.1-terra': { input: 1, output: 5, cachedInput: 0.05, cacheWrite: 1.25 },
    'gpt-6-astra': { input: 10, output: 50, cachedInput: 1, cacheWrite: 12.5 },
    'gpt-6-sol': { input: 2, output: 10, cachedInput: 0.2, cacheWrite: 2.5 },
    'gpt-6-luna': { input: 0.1, output: 0.5, cachedInput: 0.01, cacheWrite: 0.125 },
    'gpt-6-cyber': { input: 20, output: 100, cachedInput: 2, cacheWrite: 25 },
    'gpt-5.6': { input: 5, output: 30, cachedInput: 0.5, cacheWrite: 6.25 },
    'gpt-5.6-terra': { input: 2, output: 12, cachedInput: 0.2, cacheWrite: 2.5 },
    'gpt-5.6-luna': { input: 0.2, output: 1.2, cachedInput: 0.02, cacheWrite: 0.25 },
    'gpt-5.5': { input: 5, output: 30, cachedInput: 0.5 },
    'gpt-5.5-pro': { input: 30, output: 180, cachedInput: 30 },
    'gpt-5.4': { input: 2.5, output: 15, cachedInput: 0.25 },
    'gpt-5.4-pro': { input: 30, output: 180, cachedInput: 30 },
    'gpt-5.4-mini': { input: 0.75, output: 4.5, cachedInput: 0.075 },
    'gpt-5.4-nano': { input: 0.2, output: 1.25, cachedInput: 0.02 },
    'gpt-5.2': { input: 1.75, output: 14, cachedInput: 0.175 },
    'gpt-5.2-pro': { input: 21, output: 168, cachedInput: 21 },
    'gpt-5.1': { input: 1.25, output: 10, cachedInput: 0.125 },
    'gpt-4.1': { input: 2, output: 8, cachedInput: 0.5 },
    'gpt-4.1-mini': { input: 0.4, output: 1.6, cachedInput: 0.1 },
    // Older models Replit still offers; OpenAI's public list prices (2025), not in the 2026-12 price page.
    'gpt-4.1-nano': { input: 0.1, output: 0.4, cachedInput: 0.025 },
    o3: { input: 2, output: 8, cachedInput: 0.5 },
    'o3-mini': { input: 1.1, output: 4.4, cachedInput: 0.55 },
    'o4-mini': { input: 1.1, output: 4.4, cachedInput: 0.275 },
    'gpt-4o': { input: 2.5, output: 10, cachedInput: 1.25 },
    'gpt-4o-mini': { input: 0.15, output: 0.6, cachedInput: 0.075 },
    'chat-latest': { input: 5, output: 30, cachedInput: 0.5 },
  },
  fallback: { input: 10, output: 50, cachedInput: 1, cacheWrite: 12.5 },
  // Image output is $30 per 1M tokens; a high-quality ~1.5 MP image is a few thousand tokens.
  image: { 'gpt-image-2': 0.25, 'gpt-image-1': 0.25 },
  imageFallback: 0.25,
  deepResearchFlat: 3,
};

const REQUEST_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_OUTPUT = 4096;
/**
 * Reasoning tokens count against max_output_tokens (the docs suggest reserving ~25K), but the cap also counts
 * toward the rate limit, so the headroom grows with effort instead of always being large.
 */
const REASONING_HEADROOM = { low: 8_000, medium: 20_000, high: 40_000 } as const;
const JSON_HINT = 'Answer with a single valid JSON value and nothing else.';
const SOURCES: ResponseIncludable[] = ['web_search_call.action.sources'];
const POLL_INTERVAL_MS = 10_000;
const POLL_TIMEOUT_MS = 60_000;
const HEARTBEAT_MS = 60_000;
const MAX_POLL_FAILURES = 5;
const RESEARCH_INSTRUCTIONS = [
  'You are a careful research analyst. Research the question on the public web before answering.',
  'Search broadly, prefer primary and recent sources, and cross-check important facts.',
  'Write a well-structured Markdown report: a short summary first, then the findings with specific names, figures and dates.',
  'Cite the sources inline as links, and say plainly when something could not be verified.',
].join('\n');
/** Response/HTTP error codes that mean the safety system stopped the request. */
const POLICY_CODES = new Set([
  'invalid_prompt',
  'bio_policy',
  'misalignment_policy_violation',
  'content_policy_violation',
  'image_content_policy_violation',
  'moderation_blocked',
]);
/** 429 codes that will not clear by waiting (out of credit or over a spend cap). */
const BILLING_CODES = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'billing_hard_limit_reached',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'api_key_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
]);
const CONTEXT_RE = /context[_ ]length|context window|maximum context|too many (input )?tokens|input is too long/i;
const IMAGE_SIZES: Record<NonNullable<ImageRequest['aspectRatio']>, string> = {
  '1:1': '1024x1024',
  '16:9': '1536x864',
  '9:16': '864x1536',
  '4:3': '1536x1152',
  '3:4': '1152x1536',
  '4:5': '1024x1280',
};


/** [major, minor] of a `gpt-N[.M]` id; null for other families. */
function gptVersion(model: string): [number, number] | null {
  const m = /^gpt-(\d+)(?:\.(\d+))?(?![\d.])/i.exec(model);
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : null;
}

function atLeast(model: string, major: number, minor: number): boolean {
  const v = gptVersion(model);
  return v !== null && (v[0] > major || (v[0] === major && v[1] >= minor));
}

const isReasoningModel = (model: string) => !/^(gpt-3|gpt-4)|chat-latest/i.test(model);
/** Explicit cache breakpoints and prompt_cache_options exist from GPT-5.6 on. */
const hasExplicitCaching = (model: string) => atLeast(model, 5, 6);

function maxOutputLimit(model: string): number {
  if (/^gpt-4o/i.test(model)) return 16_384;
  if (/^gpt-4\.1/i.test(model)) return 32_768;
  if (/^o\d/i.test(model)) return 100_000;
  return 128_000;
}

function contextWindow(id: string): number | null {
  if (/^gpt-4o/i.test(id)) return 128_000;
  if (/^gpt-4\.1/i.test(id)) return 1_047_576;
  if (/^gpt-5\.4-(mini|nano)/i.test(id)) return 400_000;
  if (atLeast(id, 5, 4)) return 1_050_000;
  if (/^gpt-5|chat-latest/i.test(id)) return 400_000;
  if (/^o\d/i.test(id)) return 200_000;
  return null;
}


function textBlock(text: string, breakpoint: boolean): ResponseInputText {
  return breakpoint
    ? { type: 'input_text', text, prompt_cache_breakpoint: { mode: 'explicit' } }
    : { type: 'input_text', text };
}

/**
 * system → developer message; stable[] + parts → one user message. With explicit caching, breakpoints go after
 * the system block and after the LAST TWO stable blocks: the next call (one block longer) then still has a
 * lookup boundary where this call wrote, and each call writes at most three prefixes (the API allows four).
 */
function buildInput(req: LlmRequest, explicit: boolean): ResponseInputItem[] {
  const input: ResponseInputItem[] = [];
  if (req.system.trim()) input.push({ role: 'developer', content: [textBlock(req.system, explicit)] });
  const stable = (req.stable ?? []).filter((s) => s.length > 0);
  const content: ResponseInputContent[] = stable.map((s, i) => textBlock(s, explicit && i >= stable.length - 2));
  for (const part of req.parts) {
    if (part.type === 'text') {
      if (part.text) content.push({ type: 'input_text', text: part.text });
    } else {
      content.push({ type: 'input_image', image_url: `data:${part.mime};base64,${part.data}`, detail: 'auto' });
    }
  }
  // JSON mode is rejected unless the word "JSON" appears somewhere in the context.
  if (req.json && !mentionsJson(req)) content.push({ type: 'input_text', text: JSON_HINT });
  if (content.length === 0) throw new LlmError('openai', 'invalid_request', 'OpenAI: the request has no content');
  input.push({ role: 'user', content });
  return input;
}

function mentionsJson(req: LlmRequest): boolean {
  const texts = [req.system, ...(req.stable ?? []), ...req.parts.map((p) => (p.type === 'text' ? p.text : ''))];
  return texts.some((t) => /json/i.test(t));
}

/** Strict-mode copy of a portable schema (every key required, optional ones nullable), or null if not expressible. */
function strictSchema(node: unknown, optional = false): Record<string, unknown> | null {
  if (!isPlainObject(node) || typeof node.type !== 'string') return null;
  if (Object.keys(node).some((k) => !['type', 'description', 'enum', 'items', 'properties', 'required'].includes(k))) return null;
  const out: Record<string, unknown> = { ...node, type: optional ? [node.type, 'null'] : node.type };
  if (Array.isArray(node.enum) && optional) out.enum = [...node.enum, null];
  if (node.type === 'array') {
    const items = strictSchema(node.items);
    if (!items) return null;
    out.items = items;
  } else if (node.type === 'object') {
    if (!isPlainObject(node.properties)) return null;
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node.properties)) {
      const converted = strictSchema(value, !required.has(key));
      if (!converted) return null;
      props[key] = converted;
    }
    out.properties = props;
    out.required = Object.keys(props);
    out.additionalProperties = false;
  }
  return out;
}

function toFunctionTool(spec: ToolSpec): FunctionTool {
  const strict = strictSchema(spec.parameters);
  return strict
    ? { type: 'function', name: spec.name, description: spec.description, parameters: strict, strict: true }
    : { type: 'function', name: spec.name, description: spec.description, parameters: { ...spec.parameters }, strict: false };
}

function buildRequest(req: LlmRequest): ResponseCreateParamsNonStreaming {
  const explicit = hasExplicitCaching(req.model);
  const reasoning = isReasoningModel(req.model);
  const effort = req.effort ?? 'medium';
  const wanted = Math.max(16, Math.floor(req.maxOutputTokens ?? DEFAULT_MAX_OUTPUT));
  const body: ResponseCreateParamsNonStreaming = {
    model: req.model,
    input: buildInput(req, explicit),
    store: false,
    max_output_tokens: Math.min(maxOutputLimit(req.model), wanted + (reasoning ? REASONING_HEADROOM[effort] : 0)),
  };
  if (reasoning) body.reasoning = { effort };
  if (explicit) body.prompt_cache_options = { mode: 'explicit' };
  // From GPT-5.6 on the key only splits cache accounting (routing is automatic), so it is sent to older models only.
  else if (req.cacheKey) body.prompt_cache_key = req.cacheKey.slice(0, 64);
  const tools: Tool[] = (req.tools ?? []).map(toFunctionTool);
  if (req.webSearch) {
    tools.push({ type: 'web_search' });
    body.include = SOURCES;
  }
  if (tools.length > 0) body.tools = tools;
  if (req.requireTool && req.tools?.length) body.tool_choice = 'required';
  if (req.json) body.text = { format: { type: 'json_object' } };
  return body;
}


/** Strict mode sends optional arguments as null; the portable schemas never mean null, so drop them. */
function dropNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropNulls);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) if (v !== null) out[k] = dropNulls(v);
  return out;
}

function parseArgs(raw: string, name: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const value = dropNulls(JSON.parse(raw));
    if (isPlainObject(value)) return value;
  } catch {
    // fall through
  }
  log.warn(`tool call "${truncate(name, 64)}" had arguments that are not a JSON object; using {}`);
  return {};
}

function cleanUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    url.hash = '';
    if (url.searchParams.get('utm_source') === 'openai') url.searchParams.delete('utm_source');
    return url.toString();
  } catch {
    return null;
  }
}

/** url_citation annotations, deduplicated; falls back to the searched sources when the text cites none. */
function collectCitations(output: ResponseOutputItem[]): Citation[] {
  const byUrl = new Map<string, Citation>();
  const add = (raw: string, title: string) => {
    const url = cleanUrl(raw);
    if (!url) return;
    const seen = byUrl.get(url);
    if (!seen) byUrl.set(url, { url, title: title.trim() || hostOf(url) || url });
    else if (title.trim() && seen.title === (hostOf(url) || url)) seen.title = title.trim();
  };
  for (const item of output) {
    if (item.type !== 'message') continue;
    for (const part of item.content) {
      if (part.type !== 'output_text') continue;
      for (const a of part.annotations) if (a.type === 'url_citation') add(a.url, a.title);
    }
  }
  if (byUrl.size === 0) {
    for (const item of output) {
      if (item.type === 'web_search_call' && item.action?.type === 'search') {
        for (const s of item.action.sources ?? []) add(s.url, '');
      }
    }
  }
  return [...byUrl.values()];
}

function searchQueries(output: ResponseOutputItem[]): string[] {
  const out: string[] = [];
  for (const item of output) {
    if (item.type !== 'web_search_call' || item.action?.type !== 'search') continue;
    const action = item.action;
    out.push(...(action.queries ?? (action.query ? [action.query] : [])));
  }
  return out;
}

function toUsage(u: ResponseUsage | null | undefined): Usage {
  return {
    inputTokens: u?.input_tokens ?? 0,
    cachedInputTokens: u?.input_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: u?.input_tokens_details?.cache_write_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    costUsd: 0,
  };
}

function outputText(output: ResponseOutputItem[]): { text: string; refusal: string } {
  const texts: string[] = [];
  const refusals: string[] = [];
  for (const item of output) {
    if (item.type !== 'message') continue;
    const text = item.content.map((p) => (p.type === 'output_text' ? p.text : '')).join('');
    if (text.trim()) texts.push(text.trim());
    for (const p of item.content) if (p.type === 'refusal' && p.refusal.trim()) refusals.push(p.refusal.trim());
  }
  return { text: texts.join('\n\n'), refusal: refusals.join('\n\n') };
}

function failedError(res: OpenAIResponse): LlmError {
  const code = res.error?.code ?? 'unknown';
  const message = `OpenAI: the response failed (${code}): ${clean(res.error?.message ?? 'no details')}`;
  if (code === 'server_error' || code === 'vector_store_timeout') return new LlmError('openai', 'overloaded', message);
  if (code === 'rate_limit_exceeded') return new LlmError('openai', 'rate_limit', message);
  return new LlmError('openai', 'invalid_request', message);
}

function blocked(model: string): LlmResponse {
  return { text: '', toolCalls: [], stop: 'blocked', model, usage: toUsage(null), citations: [] };
}

function parseResponse(res: OpenAIResponse, requested: string): LlmResponse {
  const model = res.model || requested;
  if (res.status === 'failed') {
    if (POLICY_CODES.has(res.error?.code ?? '')) return { ...blocked(model), usage: toUsage(res.usage) };
    throw failedError(res);
  }
  const { text, refusal } = outputText(res.output);
  const toolCalls: ToolCall[] = [];
  for (const item of res.output) {
    if (item.type !== 'function_call' || item.status === 'incomplete') continue;
    toolCalls.push({ id: item.call_id || newId('call'), name: item.name, args: parseArgs(item.arguments, item.name) });
  }
  let stop: StopReason;
  const reason = res.incomplete_details?.reason;
  if (res.status === 'incomplete') stop = reason === 'max_output_tokens' ? 'max_tokens' : reason === 'content_filter' ? 'blocked' : 'other';
  else if (res.status !== 'completed') stop = 'other';
  else if (toolCalls.length > 0) stop = 'tool_calls';
  else if (!text && refusal) stop = 'refusal';
  else stop = 'end';
  return { text: text || refusal, toolCalls, stop, model, usage: toUsage(res.usage), citations: collectCitations(res.output) };
}


/** Error text is shown in the UI and logs: keep it short and never echo anything that looks like a key. */
function clean(message: string): string {
  return truncate(message.replace(/\bsk-[A-Za-z0-9_-]{6,}/g, '[redacted key]'), 500);
}

function toLlmError(err: unknown, signal?: AbortSignal): LlmError {
  if (err instanceof LlmError) return err;
  if (signal?.aborted || err instanceof APIUserAbortError || isAbortError(err)) {
    return new LlmError('openai', 'aborted', 'OpenAI request was aborted');
  }
  if (err instanceof APIConnectionTimeoutError) return new LlmError('openai', 'network', 'OpenAI request timed out');
  if (err instanceof APIConnectionError) {
    return new LlmError('openai', 'network', `OpenAI connection failed: ${clean(errorMessage(err.cause ?? err))}`);
  }
  if (err instanceof APIError) {
    const status = typeof err.status === 'number' ? err.status : undefined;
    const code = err.code ?? err.type ?? '';
    const message = `OpenAI${code && !err.message.includes(code) ? ` (${code})` : ''}: ${clean(err.message)}`;
    if (status === 401 || status === 403) return new LlmError('openai', 'auth', message, status);
    if (status === 429) {
      if (BILLING_CODES.has(code) || err.type === 'insufficient_quota') return new LlmError('openai', 'auth', message, status);
      return new LlmError('openai', 'rate_limit', message, status, { retryAfterMs: retryAfterFromHeaders(err.headers) });
    }
    if (status !== undefined && status >= 500) {
      return new LlmError('openai', 'overloaded', message, status, { retryAfterMs: retryAfterFromHeaders(err.headers) });
    }
    if (status !== undefined && status >= 400) {
      const tooLong = code === 'context_length_exceeded' || CONTEXT_RE.test(err.message);
      return new LlmError('openai', tooLong ? 'context_length' : 'invalid_request', message, status);
    }
    return new LlmError('openai', 'unknown', message, status);
  }
  return new LlmError('openai', 'unknown', `OpenAI: ${clean(errorMessage(err))}`);
}

/** The code of an HTTP error that means the safety system stopped the request, else null. */
function policyCode(err: unknown): string | null {
  if (!(err instanceof APIError) || (err.status !== 400 && err.status !== 403) || !err.code) return null;
  return POLICY_CODES.has(err.code) ? err.code : null;
}


const CHAT_RE = /^(gpt-\d|o\d)/i;
const IMAGE_RE = /^gpt-image-/i;
const EXCLUDE_RE =
  /audio|realtime|transcribe|tts|whisper|embedding|moderation|search|codex|cyber|healthcare|-law\b|deep-research|computer-use|instruct|-pro\b|chat-latest|-chat\b|oss|translate/i;
const TIER: Record<string, number> = { astra: 5, sol: 4, '': 4, terra: 3, mini: 2, sunburst: 2, luna: 1, flare: 1, nano: 0 };

function labelFor(id: string): string {
  const m = /^gpt-(image-)?([\d.]+o?)(?:-(.+))?$/i.exec(id);
  if (!m) return id;
  const words = (m[3] ?? '').split('-').filter(Boolean);
  const suffix = words.map((w) => (w === 'mini' || w === 'nano' ? w : w[0]!.toUpperCase() + w.slice(1))).join(' ');
  return `GPT-${m[1] ? 'Image-' : ''}${m[2]}${suffix ? ` ${suffix}` : ''}`;
}

function sortKey(id: string): [number, number, number] {
  const m = /^(?:gpt-(?:image-)?|o)(\d+)(?:\.(\d+))?o?(?:-(.+))?$/i.exec(id);
  if (!m) return [0, 0, 0];
  const variant = (m[3] ?? '').toLowerCase();
  return [Number(m[1]), Number(m[2] ?? 0), TIER[variant] ?? 3];
}

function toModelInfos(models: OpenAI.Models.Model[], now: number): ModelInfo[] {
  const rows: { info: ModelInfo; retiring: boolean }[] = [];
  for (const m of models) {
    const id = m.id;
    const image = IMAGE_RE.test(id);
    if (id.startsWith('ft:') || /-\d{4}-\d{2}-\d{2}$/.test(id) || (!image && (!CHAT_RE.test(id) || EXCLUDE_RE.test(id)))) continue;
    const shutdown = m.shutdown_date ? Date.parse(m.shutdown_date) : NaN;
    if (!Number.isNaN(shutdown) && shutdown <= now) continue;
    const retiring = !Number.isNaN(shutdown);
    const label = `${labelFor(id)}${retiring ? ` (retiring ${m.shutdown_date!.slice(0, 10)})` : ''}`;
    const info: ModelInfo = image
      ? { id, label, provider: 'openai', image: true, contextWindow: null }
      : { id, label, provider: 'openai', vision: true, tools: true, contextWindow: contextWindow(id) };
    rows.push({ info, retiring });
  }
  rows.sort((a, b) => {
    const ka = sortKey(a.info.id);
    const kb = sortKey(b.info.id);
    return (
      Number(!!a.info.image) - Number(!!b.info.image) ||
      Number(a.retiring) - Number(b.retiring) ||
      kb[0] - ka[0] ||
      kb[1] - ka[1] ||
      kb[2] - ka[2] ||
      a.info.id.localeCompare(b.info.id)
    );
  });
  return rows.map((r) => r.info);
}


// ───────────────────────────────────────────────────────────── gateway (Replit AI Integrations)

/** Optional parts of a Responses request that a gateway may not accept (see server/llm/degrade.ts). */
const RESPONSES_FEATURES: OptionalFeature<ResponseCreateParamsNonStreaming>[] = [
  {
    id: 'cache',
    label: 'prompt-cache settings',
    present: (b) => b.prompt_cache_options !== undefined || b.prompt_cache_key !== undefined || JSON.stringify(b.input).includes('prompt_cache_breakpoint'),
    strip: ({ prompt_cache_options: _o, prompt_cache_key: _k, ...rest }) => ({
      ...rest,
      input: Array.isArray(rest.input)
        ? rest.input.map((item) =>
            isPlainObject(item) && Array.isArray(item.content)
              ? ({ ...item, content: item.content.map((c) => (isPlainObject(c) && 'prompt_cache_breakpoint' in c ? (({ prompt_cache_breakpoint: _, ...t }) => t)(c) : c)) } as ResponseInputItem)
              : item,
          )
        : rest.input,
    }),
    blame: /prompt_cache/i,
  },
  { id: 'sources', label: 'the search-sources include', present: (b) => Boolean(b.include?.length), strip: ({ include: _, ...rest }) => rest, blame: /\binclude\b|action\.sources/i },
  { id: 'store', label: 'the store flag', present: (b) => b.store !== undefined, strip: ({ store: _, ...rest }) => rest, blame: /\bstore\b/i },
];

const CHAT_FEATURES: OptionalFeature<ChatCompletionCreateParamsNonStreaming>[] = [
  {
    id: 'effort',
    label: 'the reasoning effort',
    present: (b) => b.reasoning_effort !== undefined,
    strip: ({ reasoning_effort: _, ...rest }) => rest,
    blame: /reasoning_effort/i,
  },
  {
    id: 'max-completion',
    label: 'max_completion_tokens (max_tokens instead)',
    present: (b) => b.max_completion_tokens !== undefined,
    strip: ({ max_completion_tokens: max, ...rest }) => ({ ...rest, max_tokens: max }),
    blame: /max_completion_tokens/i,
  },
];

const IMAGE_FEATURES: OptionalFeature<ImageGenerateParamsNonStreaming>[] = [
  { id: 'quality', label: 'the image quality setting', present: (b) => b.quality !== undefined, strip: ({ quality: _, ...rest }) => rest, blame: /\bquality\b/i },
  { id: 'format', label: 'the image output format', present: (b) => b.output_format !== undefined, strip: ({ output_format: _, ...rest }) => rest, blame: /output_format/i },
  { id: 'size', label: 'the image size', present: (b) => b.size !== undefined, strip: ({ size: _, ...rest }) => rest, blame: /\bsize\b/i },
];

/** Chat Completions version of a request, for gateways without the Responses API (no web search there). */
function buildChatRequest(req: LlmRequest): ChatCompletionCreateParamsNonStreaming {
  if (req.webSearch) throw new LlmError('openai', 'invalid_request', 'OpenAI: web search needs the Responses API, which this gateway does not offer');
  const reasoning = isReasoningModel(req.model);
  const effort = req.effort ?? 'medium';
  const wanted = Math.max(16, Math.floor(req.maxOutputTokens ?? DEFAULT_MAX_OUTPUT));
  const messages: ChatCompletionMessageParam[] = [];
  if (req.system.trim()) messages.push({ role: 'system', content: req.system });
  const content: ChatCompletionContentPart[] = (req.stable ?? []).filter((t) => t.length > 0).map((text) => ({ type: 'text', text }));
  for (const part of req.parts) {
    if (part.type === 'text') {
      if (part.text) content.push({ type: 'text', text: part.text });
    } else {
      content.push({ type: 'image_url', image_url: { url: `data:${part.mime};base64,${part.data}`, detail: 'auto' } });
    }
  }
  if (req.json && !mentionsJson(req)) content.push({ type: 'text', text: JSON_HINT });
  if (content.length === 0) throw new LlmError('openai', 'invalid_request', 'OpenAI: the request has no content');
  messages.push({ role: 'user', content });
  const body: ChatCompletionCreateParamsNonStreaming = {
    model: req.model,
    messages,
    max_completion_tokens: Math.min(maxOutputLimit(req.model), wanted + (reasoning ? REASONING_HEADROOM[effort] : 0)),
  };
  if (reasoning) body.reasoning_effort = effort;
  const tools: ChatCompletionTool[] = (req.tools ?? []).map((spec) => {
    const fn = toFunctionTool(spec);
    return { type: 'function', function: { name: fn.name, description: fn.description ?? '', parameters: fn.parameters ?? {}, strict: fn.strict ?? false } };
  });
  if (tools.length) body.tools = tools;
  if (req.requireTool && req.tools?.length) body.tool_choice = 'required';
  if (req.json) body.response_format = { type: 'json_object' };
  return body;
}

function parseChat(res: ChatCompletion, requested: string): LlmResponse {
  const model = res.model || requested;
  const choice = res.choices?.[0];
  const msg = choice?.message;
  const text = (msg?.content ?? '').trim();
  const refusal = (msg?.refusal ?? '').trim();
  const toolCalls: ToolCall[] = [];
  for (const tc of msg?.tool_calls ?? []) {
    if (tc.type === 'function') toolCalls.push({ id: tc.id || newId('call'), name: tc.function.name, args: parseArgs(tc.function.arguments, tc.function.name) });
  }
  const reason = choice?.finish_reason;
  if (reason === 'length') toolCalls.length = 0; // arguments cut off mid-way
  const stop: StopReason =
    reason === 'content_filter' ? 'blocked' : reason === 'length' ? 'max_tokens' : toolCalls.length ? 'tool_calls' : !text && refusal ? 'refusal' : reason === 'stop' || reason === 'tool_calls' ? 'end' : 'other';
  const u = res.usage;
  const usage: Usage = {
    inputTokens: u?.prompt_tokens ?? 0,
    cachedInputTokens: u?.prompt_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: 0,
    outputTokens: u?.completion_tokens ?? 0,
    costUsd: 0,
  };
  return { text: text || refusal, toolCalls, stop, model, usage, citations: [] };
}

/** The gateway has no route for the Responses API (a 404/405/501 that is not about the model). */
class ResponsesMissing extends Error {}

function routeMissing(err: unknown): boolean {
  if (!(err instanceof APIError) || (err.status !== 404 && err.status !== 405 && err.status !== 501)) return false;
  return err.code !== 'model_not_found' && !/\bmodels?\b/i.test(err.message);
}

export const createOpenAIProvider: ProviderFactory = (apiKey, endpoint) => {
  const key = apiKey.trim();
  const replit = endpoint?.profile === 'replit';
  const scrubbed = (m: string) => (endpoint ? scrubGateway(m, { apiKey: key, baseUrl: endpoint.baseUrl }) : m);
  const gateway = endpoint ? createDegrader('openai', RESPONSES_FEATURES, log, scrubbed) : null;
  const chatGateway = endpoint ? createDegrader('openai', CHAT_FEATURES, log, scrubbed) : null;
  const imageGateway = endpoint ? createDegrader('openai', IMAGE_FEATURES, log, scrubbed) : null;
  /** Gateway facts learned at run time (no Responses API, no model listing), for the self-check. */
  const notes = new Set<string>();
  let responsesApi = true;
  let sdk: OpenAI | null = null;
  const client = (): OpenAI => {
    if (!key) throw new LlmError('openai', 'auth', 'No OpenAI API key is configured');
    // The brain retries and falls back itself, so the SDK must not retry on its own.
    sdk ??= new OpenAI({
      apiKey: key,
      ...(endpoint ? { baseURL: endpoint.baseUrl } : {}),
      adminAPIKey: null,
      timeout: REQUEST_TIMEOUT_MS,
      maxRetries: 0,
      logLevel: 'warn',
      logger: {
        error: (msg: string) => log.error(clean(scrubbed(msg))),
        warn: (msg: string) => log.warn(clean(scrubbed(msg))),
        info: () => undefined,
        debug: () => undefined,
      },
    });
    return sdk;
  };

  /** Converts SDK errors for the degrader, but leaves safety stops and a missing route recognisable. */
  async function gatewayRun<R>(send: () => Promise<R>, signal: AbortSignal | undefined, route: 'responses' | 'other'): Promise<R> {
    try {
      return await send();
    } catch (err) {
      if (policyCode(err)) throw err;
      if (route === 'responses' && routeMissing(err)) throw new ResponsesMissing(clean(scrubbed(errorMessage(err))));
      throw toLlmError(err, signal);
    }
  }

  async function chatCall(req: LlmRequest): Promise<LlmResponse> {
    const body = buildChatRequest(req);
    try {
      const res = await chatGateway!.send(body, (b) => gatewayRun(() => client().chat.completions.create(b, { signal: req.signal }), req.signal, 'other'));
      return parseChat(res, req.model);
    } catch (err) {
      const code = policyCode(err);
      if (code) {
        log.warn(`${req.model}: request stopped by the safety system (${code})`);
        return blocked(req.model);
      }
      throw toLlmError(err, req.signal);
    }
  }

  async function call(req: LlmRequest): Promise<LlmResponse> {
    if (gateway && !responsesApi) return chatCall(req);
    const body = buildRequest(req);
    try {
      const res = gateway
        ? await gateway.send(body, (b) => gatewayRun(() => client().responses.create(b, { signal: req.signal }), req.signal, 'responses'))
        : await client().responses.create(body, { signal: req.signal });
      return parseResponse(res, req.model);
    } catch (err) {
      if (err instanceof ResponsesMissing) {
        responsesApi = false;
        notes.add('the Responses API (using Chat Completions)');
        log.warn(`the gateway has no Responses API (${truncate(err.message, 300)}); using Chat Completions from now on`);
        return chatCall(req);
      }
      const code = policyCode(err);
      if (code) {
        log.warn(`${req.model}: request stopped by the safety system (${code})`);
        return blocked(req.model);
      }
      throw toLlmError(err, req.signal);
    }
  }

  async function listModels(): Promise<ModelInfo[]> {
    try {
      const all: OpenAI.Models.Model[] = [];
      for await (const m of client().models.list()) all.push(m);
      return toModelInfos(all, Date.now());
    } catch (err) {
      const e = toLlmError(err);
      if (!replit || e.kind === 'aborted') throw e;
      // Model listing through Replit is not documented: fall back to the models Replit publishes.
      if (!notes.has('model listing')) log.warn(`the gateway did not list models (${truncate(scrubbed(e.message), 300)}); using Replit's published list`);
      notes.add('model listing');
      return replitModelInfos('openai');
    }
  }

  async function validate(): Promise<void> {
    try {
      await client().models.list();
    } catch (err) {
      throw toLlmError(err);
    }
  }

  async function generateImage(req: ImageRequest): Promise<ImageResult> {
    const prompt = req.prompt.trim();
    if (!prompt) throw new LlmError('openai', 'invalid_request', 'OpenAI: the image prompt is empty');
    if (prompt.length > 32_000) throw new LlmError('openai', 'invalid_request', 'OpenAI: the image prompt is longer than 32,000 characters');
    try {
      const params: ImageGenerateParamsNonStreaming = { model: req.model, prompt, n: 1, size: IMAGE_SIZES[req.aspectRatio ?? '1:1'] as ImageGenerateParamsNonStreaming['size'], quality: 'high', output_format: 'png' };
      const res = imageGateway
        ? await imageGateway.send(params, (b) => gatewayRun(() => client().images.generate(b, { signal: req.signal }), req.signal, 'other'))
        : await client().images.generate(params, { signal: req.signal });
      const b64 = res.data?.[0]?.b64_json;
      if (!b64) throw new LlmError('openai', 'unknown', 'OpenAI returned no image data');
      const format = res.output_format ?? 'png';
      return {
        mime: format === 'svg' ? 'image/svg+xml' : `image/${format}`,
        data: Buffer.from(b64, 'base64'),
        model: res.model ?? req.model,
        usage: {
          inputTokens: res.usage?.input_tokens ?? 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: res.usage?.output_tokens ?? 0,
          costUsd: 0,
        },
      };
    } catch (err) {
      throw toLlmError(err, req.signal);
    }
  }

  /** The documented successor of the retired deep-research models: web search + high reasoning in background mode. */
  async function deepResearch(req: DeepResearchRequest & { model: string }): Promise<DeepResearchResult> {
    const minutes = req.maxMinutes ?? 20;
    const started = Date.now();
    const deadline = started + minutes * 60_000;
    const progress = (note: string) => {
      try {
        req.onProgress?.(note);
      } catch (err) {
        log.warn(`deep research progress callback failed: ${errorMessage(err)}`);
      }
    };
    const body: ResponseCreateParamsNonStreaming = {
      model: req.model,
      store: false,
      background: true,
      input: [
        { role: 'developer', content: RESEARCH_INSTRUCTIONS },
        { role: 'user', content: req.question },
      ],
      tools: [{ type: 'web_search' }],
      include: SOURCES,
    };
    if (isReasoningModel(req.model)) body.reasoning = { effort: atLeast(req.model, 5, 2) ? 'xhigh' : 'high' };

    let res: OpenAIResponse;
    try {
      res = await client().responses.create(body, { signal: req.signal, timeout: POLL_TIMEOUT_MS });
    } catch (err) {
      throw toLlmError(err, req.signal);
    }
    progress('Deep research started');
    const queries = new Set<string>();
    let failures = 0;
    let lastNote = Date.now();
    try {
      while (res.status === 'queued' || res.status === 'in_progress') {
        if (Date.now() >= deadline) {
          throw new LlmError('openai', 'unknown', `Deep research did not finish within ${minutes} minute${minutes === 1 ? '' : 's'}`);
        }
        await sleep(POLL_INTERVAL_MS, req.signal);
        try {
          res = await client().responses.retrieve(res.id, { include: SOURCES }, { signal: req.signal, timeout: POLL_TIMEOUT_MS });
          failures = 0;
        } catch (err) {
          const e = toLlmError(err, req.signal);
          if (!e.retryable || ++failures >= MAX_POLL_FAILURES) throw e;
          log.warn(`deep research poll failed (${failures}/${MAX_POLL_FAILURES}): ${e.message}`);
          continue;
        }
        for (const q of searchQueries(res.output)) {
          if (queries.has(q)) continue;
          queries.add(q);
          progress(`Searching: ${truncate(q, 120)}`);
          lastNote = Date.now();
        }
        if (Date.now() - lastNote >= HEARTBEAT_MS) {
          lastNote = Date.now();
          progress(`Still researching (${Math.round((Date.now() - started) / 60_000)} min so far)`);
        }
      }
    } catch (err) {
      const cancelled = await client()
        .responses.cancel(res.id, { signal: AbortSignal.timeout(15_000), timeout: 15_000 })
        .catch((e: unknown) => {
          log.warn(`could not cancel deep research ${res.id}: ${clean(errorMessage(e))}`);
          return null;
        });
      // The run was started and billed even though it produced no report: the brain must count it.
      throw toLlmError(err, req.signal).withDetails({ billedUsage: toUsage(cancelled?.usage ?? res.usage), billedModel: res.model || req.model });
    }

    const { text } = outputText(res.output);
    const billed = { billedUsage: toUsage(res.usage), billedModel: res.model || req.model };
    if (res.status === 'failed') throw failedError(res).withDetails(billed);
    if (res.status === 'cancelled') throw new LlmError('openai', 'unknown', 'OpenAI: the deep research run was cancelled', undefined, billed);
    if (!text) throw new LlmError('openai', 'unknown', `OpenAI: deep research ended (${res.status}) without a report`, undefined, billed);
    if (res.status === 'incomplete') log.warn(`deep research report is incomplete (${res.incomplete_details?.reason ?? 'unknown reason'})`);
    progress('Deep research finished');
    return { report: text, citations: collectCitations(res.output), usage: toUsage(res.usage), model: res.model || req.model };
  }

  const provider: LlmProvider = {
    id: 'openai',
    call,
    listModels,
    validate,
    defaults: () => ({ ...(replit ? REPLIT_DEFAULTS.openai : OPENAI_DEFAULTS) }),
    generateImage,
    deepResearch,
  };
  if (!endpoint) return provider;
  const offers = (cap: 'search' | 'image' | 'deepResearch') => !replit || endpoint.probe === true || REPLIT_CAPABILITIES.openai.includes(cap);
  const out: LlmProvider = {
    ...provider,
    webSearch: offers('search'),
    degraded: () => [...(gateway?.dropped() ?? []), ...(chatGateway?.dropped() ?? []), ...(imageGateway?.dropped() ?? []), ...notes],
  };
  if (!offers('image')) delete out.generateImage;
  if (!offers('deepResearch')) delete out.deepResearch;
  return out;
};
