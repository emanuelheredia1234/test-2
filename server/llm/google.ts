import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  ThinkingLevel,
  type Content,
  type FunctionDeclaration,
  type GenerateContentConfig,
  type GenerateContentResponse,
  type GenerateContentResponseUsageMetadata,
  type GroundingMetadata,
  type Interactions,
  type Model,
  type Part as GooglePart,
  type ThinkingConfig,
  type Tool,
} from '@google/genai';
import type { ModelInfo, ModelRole } from '../../shared/types';
import { createLogger } from '../util/log';
import { errorMessage, hostMatches, hostOf, isPlainObject, newId, sleep, truncate } from '../util/misc';
import { createDegrader, type OptionalFeature } from './degrade';
import type { ProviderPricing } from './pricing';
import { REPLIT_CAPABILITIES, REPLIT_DEFAULTS, replitModelInfos, scrubGateway } from './replit';
import { durationToMs } from './retry-after';
import {
  LlmError,
  ZERO_USAGE,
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
  type VideoRequest,
} from './types';

/** Vendor "-latest" aliases keep working as Google ships new versions behind them (2-week notice per swap). */
export const GOOGLE_DEFAULTS: Partial<Record<ModelRole, string>> = {
  agent: 'gemini-pro-latest',
  research: 'gemini-pro-latest',
  fast: 'gemini-flash-latest',
  image: 'gemini-nano-banana-3',
};

/** Paid-tier list prices (USD / 1M tokens) from ai.google.dev/gemini-api/docs/pricing, December 2026. */
export const GOOGLE_PRICING: ProviderPricing = {
  text: {
    // Aliases are priced like the most expensive model they can plausibly point to; responses normally
    // report the concrete model in `modelVersion`, which is priced by its own entry below.
    'gemini-pro-latest': { input: 4, output: 20, cachedInput: 0.2 },
    'gemini-flash-latest': { input: 1.5, output: 7.5, cachedInput: 0.15 },
    'gemini-flash-lite-latest': { input: 0.3, output: 2.5, cachedInput: 0.03 },
    'gemini-4-carbon': { input: 4, output: 20, cachedInput: 0.2 },
    'gemini-4-argon': { input: 4, output: 20, cachedInput: 0.2 },
    'gemini-4-neon': { input: 3, output: 15, cachedInput: 0.15 },
    'gemini-4-hydrogen': { input: 1.5, output: 7.5, cachedInput: 0.075 },
    // 3.8/3.6 Flash: list price from 2027-01-01 (half price until then) so estimates stay on the safe side.
    'gemini-3.8-flash': { input: 1.5, output: 7.5, cachedInput: 0.15 },
    'gemini-3.7-flash': { input: 1.5, output: 7.5, cachedInput: 0.15 },
    'gemini-3.6-flash': { input: 1.5, output: 7.5, cachedInput: 0.15 },
    'gemini-3.5-flash': { input: 1.5, output: 7.5, cachedInput: 0.15 },
    'gemini-3.5-flash-lite': { input: 0.3, output: 2.5, cachedInput: 0.03 },
    'gemini-3.1-pro': { input: 2, output: 12, cachedInput: 0.2 },
    'gemini-3.1-flash-lite': { input: 0.25, output: 1.5, cachedInput: 0.025 },
    // Gemini 3 Pro Preview (offered through Replit), prompts up to 200K tokens.
    'gemini-3-pro': { input: 2, output: 12, cachedInput: 0.2 },
    'gemini-3-flash': { input: 0.5, output: 3, cachedInput: 0.05 },
    'gemini-2.5-pro': { input: 1.5, output: 7.5, cachedInput: 0.15 },
    'gemini-2.5-flash': { input: 0.3, output: 2.5, cachedInput: 0.03 },
    'gemini-2.5-flash-lite': { input: 0.1, output: 0.4, cachedInput: 0.01 },
    // Deep Research bills the underlying model plus ~$14 per 1,000 Google searches, which are not reported
    // as tokens; the output rate is raised so a typical run lands in Google's published $1–3 range.
    'deep-research': { input: 4, output: 35, cachedInput: 0.4 },
  },
  fallback: { input: 4, output: 20 },
  // Per 1K-resolution image (the default size), rounded up for the prompt and thinking tokens.
  image: {
    'gemini-nano-banana-3': 0.04,
    'gemini-nano-banana-2.1': 0.04,
    'gemini-3.1-flash-lite-image': 0.04,
    'gemini-3.1-flash-image': 0.07,
    'gemini-2.5-flash-image': 0.04,
    'gemini-3-pro-image': 0.14,
    'nano-banana-pro': 0.14,
  },
  imageFallback: 0.15,
  deepResearchFlat: 3,
};

const REQUEST_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
const DEEP_RESEARCH_AGENT = 'deep-research-preview-04-2026';
const POLL_INTERVAL_MS = 10_000;
const HEARTBEAT_MS = 60_000;
const MAX_POLL_FAILURES = 5;
const FINISHED_STATUSES = new Set(['completed', 'failed', 'cancelled', 'incomplete', 'budget_exceeded']);

const log = createLogger('llm:google');

const IMAGE_MODEL = /image|nano-banana/;
const NOT_CHAT_MODEL =
  /tts|embedding|live|native-audio|transcribe|robotics|computer-use|customtools|omni|antigravity|deep-research|decision/;
const BLOCKED_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'MODEL_ARMOR',
  'ESCALATION',
  'PUP_LIMITED_DISABLED',
]);
const THINKING_LEVEL = { low: ThinkingLevel.LOW, medium: ThinkingLevel.MEDIUM, high: ThinkingLevel.HIGH } as const;
const THINKING_BUDGET = { low: 1024, medium: 4096, high: 16384 } as const;
/**
 * maxOutputTokens caps thinking plus the visible answer (ai.google.dev thinking docs, "Token limits"), so the
 * caller's limit (sized for the answer) gets this much room on top on thinking models, by effort.
 */
const THINKING_HEADROOM = { low: 8_000, medium: 20_000, high: 40_000 } as const;
/** Per-request output cap that every current model accepts (direct non-streaming Carbon/Argon calls stop at 32K). */
const MAX_OUTPUT_WITH_THINKING = 32_768;
const VIDEO_SYSTEM =
  'Answer the question using only what is shown and said in the video. If the video does not answer it, say so plainly.';

/** One generateContent request, as the gateway degrader sees it. */
interface Generate {
  model: string;
  contents: Content[];
  config: GenerateContentConfig;
}

/** Optional parts of a request that a gateway may not accept (see server/llm/degrade.ts). */
const GATEWAY_FEATURES: OptionalFeature<Generate>[] = [
  {
    id: 'thinking',
    label: 'the thinking setting',
    present: (g) => g.config.thinkingConfig !== undefined,
    strip: (g) => {
      const { thinkingConfig: _, ...config } = g.config;
      return { ...g, config };
    },
    blame: /thinking/i,
  },
];

export const createGoogleProvider: ProviderFactory = (apiKey, endpoint) => {
  // The SDK defaults to API v1, which lacks the -latest aliases and the Interactions API. A gateway's path carries
  // its own version (none for Replit's, see REPLIT_GATEWAY).
  const client = endpoint
    ? new GoogleGenAI({ apiKey, httpOptions: { apiVersion: endpoint.apiVersion ?? '', baseUrl: endpoint.baseUrl, timeout: REQUEST_TIMEOUT_MS } })
    : new GoogleGenAI({ apiKey, apiVersion: 'v1beta', httpOptions: { timeout: REQUEST_TIMEOUT_MS } });
  const replit = endpoint?.profile === 'replit';
  const scrub = (m: string) => scrubGateway(m, endpoint ? { apiKey, baseUrl: endpoint.baseUrl } : null);
  const gateway = endpoint ? createDegrader('google', GATEWAY_FEATURES, log, scrub) : null;
  /** Gateway facts learned at run time (no model listing), for the self-check. */
  const notes = new Set<string>();

  async function send(model: string, contents: Content[], config: GenerateContentConfig, signal?: AbortSignal) {
    try {
      return await client.models.generateContent({ model, contents, config: { ...config, abortSignal: signal } });
    } catch (err) {
      throw toLlmError(err, signal);
    }
  }

  async function generate(model: string, contents: Content[], config: GenerateContentConfig, signal?: AbortSignal) {
    if (signal?.aborted) throw new LlmError('google', 'aborted', 'The request was aborted');
    if (!gateway) return send(model, contents, config, signal);
    return gateway.send({ model, contents, config }, (g) => send(g.model, g.contents, g.config, signal));
  }

  async function deepResearch(req: DeepResearchRequest & { model: string }): Promise<DeepResearchResult> {
    const question = req.question.trim();
    if (!question) throw new LlmError('google', 'invalid_request', 'The research question is empty');
    const agent = req.model.startsWith('deep-research') ? req.model : DEEP_RESEARCH_AGENT;
    const maxMinutes = req.maxMinutes ?? 20;
    const deadline = Date.now() + maxMinutes * 60_000;
    const progress = (note: string) => {
      try {
        req.onProgress?.(note);
      } catch (err) {
        log.warn('deep research progress callback failed', errorMessage(err));
      }
    };
    const options = () => ({ signal: req.signal, timeout_ms: 60_000 });

    let interaction: Interactions.Interaction;
    try {
      interaction = await client.interactions.create(
        {
          agent,
          input: question,
          background: true,
          store: true,
          agent_config: { type: 'deep-research', thinking_summaries: 'auto', visualization: 'off' },
        },
        options(),
      );
    } catch (err) {
      throw toLlmError(err, req.signal);
    }
    progress('Deep research started');
    const started = Date.now();
    let seenSteps = 0;
    let lastNote = started;
    let failures = 0;
    try {
      while (interaction.status === 'in_progress' || interaction.status === 'queued') {
        if (Date.now() >= deadline) {
          throw new LlmError('google', 'unknown', `Deep research did not finish within ${maxMinutes} minutes`);
        }
        await sleep(POLL_INTERVAL_MS, req.signal);
        try {
          interaction = await client.interactions.get(interaction.id, null, options());
          failures = 0;
        } catch (err) {
          const mapped = toLlmError(err, req.signal);
          if (!mapped.retryable || ++failures >= MAX_POLL_FAILURES) throw mapped;
          continue;
        }
        const steps = interaction.steps ?? [];
        for (const note of steps.slice(seenSteps).map(progressNote)) {
          if (!note) continue;
          progress(note);
          lastNote = Date.now();
        }
        seenSteps = Math.max(seenSteps, steps.length);
        if (Date.now() - lastNote >= HEARTBEAT_MS) {
          progress(`Still researching (${Math.round((Date.now() - started) / 60_000)} min so far)`);
          lastNote = Date.now();
        }
      }
      const report = reportText(interaction);
      if (interaction.status !== 'completed' && !(interaction.status === 'incomplete' && report)) {
        const detail = (interaction.errors ?? []).map((e) => e.message ?? e.code).filter(Boolean).join('; ');
        throw new LlmError('google', 'unknown', `Deep research ended with status "${interaction.status}"${detail ? `: ${detail}` : ''}`);
      }
      if (!report) throw new LlmError('google', 'unknown', 'Deep research finished without a report');
      progress('Deep research finished');
      return { report, citations: researchCitations(interaction, report), usage: interactionUsage(interaction.usage), model: agent };
    } catch (err) {
      if (!FINISHED_STATUSES.has(interaction.status)) {
        // Stop server-side work (and billing) for a run we are giving up on.
        try {
          const cancelled = await client.interactions.cancel(interaction.id, null, { signal: AbortSignal.timeout(15_000) });
          if (cancelled?.usage) interaction = { ...interaction, usage: cancelled.usage };
        } catch (cancelErr) {
          log.warn('could not cancel deep research interaction', errorMessage(cancelErr));
        }
      }
      // The run was started, so Google bills it even though it produced no report: the brain must count it.
      throw toLlmError(err, req.signal).withDetails({ billedUsage: interactionUsage(interaction.usage), billedModel: agent });
    }
  }

  const provider = {
    id: 'google',

    async call(req: LlmRequest): Promise<LlmResponse> {
      const res = await generate(req.model, [userContent(req)], buildConfig(req), req.signal);
      return parseResponse(res, req.model);
    },

    async listModels(): Promise<ModelInfo[]> {
      try {
        const pager = await client.models.list({ config: { pageSize: 1000 } });
        const models: ModelInfo[] = [];
        for await (const model of pager) {
          const info = toModelInfo(model);
          if (info) models.push(info);
        }
        return models.sort(compareModels);
      } catch (err) {
        const e = toLlmError(err);
        if (!replit || e.kind === 'aborted') throw e;
        // Model listing through Replit is not documented: fall back to the models Replit publishes.
        if (!notes.has('model listing')) log.warn(`the gateway did not list models (${truncate(scrub(e.message), 300)}); using Replit's published list`);
        notes.add('model listing');
        return replitModelInfos('google');
      }
    },

    async validate(): Promise<void> {
      try {
        await client.models.list({ config: { pageSize: 1 } });
      } catch (err) {
        throw toLlmError(err);
      }
    },

    defaults: () => ({ ...(replit ? REPLIT_DEFAULTS.google : GOOGLE_DEFAULTS) }),

    async generateImage(req: ImageRequest): Promise<ImageResult> {
      if (!req.prompt.trim()) throw new LlmError('google', 'invalid_request', 'The image prompt is empty');
      // Nano Banana models reject maxOutputTokens, so it is deliberately not sent.
      const config: GenerateContentConfig = { responseModalities: ['IMAGE'] };
      if (req.aspectRatio) config.imageConfig = { aspectRatio: req.aspectRatio };
      const res = await generate(req.model, [{ role: 'user', parts: [{ text: req.prompt }] }], config, req.signal);
      const parts = res.candidates?.[0]?.content?.parts ?? [];
      // Thinking image models emit interim drafts as thought parts; the final image is the last non-thought one.
      const image = parts.filter((p) => !p.thought && p.inlineData?.data && p.inlineData.mimeType?.startsWith('image/')).pop();
      if (!image?.inlineData?.data) {
        const reason = res.promptFeedback?.blockReason ?? res.candidates?.[0]?.finishReason ?? 'no candidates';
        const blocked = stopReason(res, false) === 'blocked';
        throw new LlmError(
          'google',
          blocked ? 'invalid_request' : 'unknown',
          blocked ? `The image request was blocked by Google's safety filters (${reason})` : `The model returned no image (${reason})`,
        );
      }
      return {
        mime: image.inlineData.mimeType ?? 'image/png',
        data: Buffer.from(image.inlineData.data, 'base64'),
        model: servedModel(res.modelVersion, req.model),
        usage: usageOf(res.usageMetadata),
      };
    },

    async analyzeVideo(req: VideoRequest): Promise<LlmResponse> {
      const fileUri = youtubeUrl(req.url);
      if (!fileUri) throw new LlmError('google', 'invalid_request', 'Only public YouTube video URLs can be analysed');
      if (!req.question.trim()) throw new LlmError('google', 'invalid_request', 'The question about the video is empty');
      const thinking = thinkingFor(req.model, 'medium');
      const config: GenerateContentConfig = {
        systemInstruction: { parts: [{ text: VIDEO_SYSTEM }] },
        maxOutputTokens: outputLimit(DEFAULT_MAX_OUTPUT_TOKENS, thinking ? 'medium' : null),
      };
      if (thinking) config.thinkingConfig = thinking;
      const contents: Content[] = [{ role: 'user', parts: [{ fileData: { fileUri } }, { text: req.question }] }];
      return parseResponse(await generate(req.model, contents, config, req.signal), req.model);
    },

    deepResearch,
  } satisfies LlmProvider;
  if (!endpoint) return provider;
  const offers = (cap: 'search' | 'image' | 'video' | 'deepResearch') => !replit || endpoint.probe === true || REPLIT_CAPABILITIES.google.includes(cap);
  const out: LlmProvider = { ...provider, webSearch: offers('search'), degraded: () => [...(gateway?.dropped() ?? []), ...notes] };
  if (!offers('image')) delete out.generateImage;
  if (!offers('video')) delete out.analyzeVideo;
  if (!offers('deepResearch')) delete out.deepResearch;
  return out;
};

// ───────────────────────────────────────────────────────────── request building

function buildConfig(req: LlmRequest): GenerateContentConfig {
  const answerTokens = req.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const effort = req.effort ?? 'medium';
  const thinking = thinkingFor(req.model, effort);
  const config: GenerateContentConfig = { maxOutputTokens: outputLimit(answerTokens, thinking ? effort : null) };
  if (req.system.trim()) config.systemInstruction = { parts: [{ text: req.system }] };
  if (thinking) config.thinkingConfig = thinking;
  const tools: Tool[] = [];
  if (req.tools?.length) {
    tools.push({ functionDeclarations: req.tools.map(functionDeclaration) });
    // Every Gemini model with function calling accepts mode ANY.
    if (req.requireTool) config.toolConfig = { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY } };
  } else if (req.json) {
    config.responseMimeType = 'application/json';
  }
  if (req.webSearch) tools.push({ googleSearch: {} });
  if (tools.length) config.tools = tools;
  return config;
}

/** Order matters for implicit prefix caching: stable blocks first (only ever appended to), volatile parts last. */
function userContent(req: LlmRequest): Content {
  const parts: GooglePart[] = (req.stable ?? []).filter((block) => block.length > 0).map((text) => ({ text }));
  for (const part of req.parts) {
    if (part.type === 'text') {
      if (part.text.length > 0) parts.push({ text: part.text });
    } else {
      parts.push({ inlineData: { mimeType: part.mime, data: part.data } });
    }
  }
  if (!parts.length) throw new LlmError('google', 'invalid_request', 'The request has no content');
  return { role: 'user', parts };
}

/** maxOutputTokens for a call whose visible answer needs `answerTokens`, plus thinking room when `effort` is set. */
function outputLimit(answerTokens: number, effort: 'low' | 'medium' | 'high' | null): number {
  if (!effort) return answerTokens;
  return Math.max(answerTokens, Math.min(MAX_OUTPUT_WITH_THINKING, answerTokens + THINKING_HEADROOM[effort]));
}

function thinkingFor(model: string, effort: 'low' | 'medium' | 'high'): ThinkingConfig | undefined {
  const id = bareId(model);
  if (id.startsWith('gemma-') || IMAGE_MODEL.test(id)) return undefined;
  // Gemini 2.x only understands token budgets; the budget fits inside the headroom outputLimit() adds.
  if (/^gemini-2\./.test(id)) {
    return { thinkingBudget: THINKING_BUDGET[effort] };
  }
  return { thinkingLevel: THINKING_LEVEL[effort] };
}

function functionDeclaration(tool: ToolSpec): FunctionDeclaration {
  const declaration: FunctionDeclaration = { name: tool.name, description: tool.description };
  const schema = portableSchema(tool.parameters);
  if (isPlainObject(schema.properties) && Object.keys(schema.properties).length > 0) {
    declaration.parametersJsonSchema = { ...schema, type: 'object' };
  }
  return declaration;
}

/** Keeps only the portable JSON-schema keywords (see JsonSchema); Gemini rejects several others. */
function portableSchema(node: unknown): Record<string, unknown> {
  if (!isPlainObject(node)) return {};
  const out: Record<string, unknown> = {};
  if (typeof node.type === 'string') out.type = node.type;
  if (typeof node.description === 'string') out.description = node.description;
  if (Array.isArray(node.enum)) out.enum = node.enum.filter((v) => typeof v === 'string' || typeof v === 'number');
  if (isPlainObject(node.items)) out.items = portableSchema(node.items);
  if (isPlainObject(node.properties)) {
    const properties = Object.fromEntries(Object.entries(node.properties).map(([key, value]) => [key, portableSchema(value)]));
    out.properties = properties;
    if (Array.isArray(node.required)) {
      const required = node.required.filter((name): name is string => typeof name === 'string' && name in properties);
      if (required.length) out.required = required;
    }
  }
  return out;
}

/** Canonical watch URL for youtube.com / youtu.be links, or null for anything else. */
function youtubeUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = hostOf(url.href);
  let id: string | null = null;
  if (hostMatches(host, 'youtu.be')) id = url.pathname.split('/')[1] ?? null;
  else if (hostMatches(host, 'youtube.com')) {
    const [, kind, value] = url.pathname.split('/');
    id = kind === 'watch' ? url.searchParams.get('v') : ['shorts', 'embed', 'live', 'v'].includes(kind ?? '') ? (value ?? null) : null;
  }
  return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
}

// ───────────────────────────────────────────────────────────── response parsing

function parseResponse(res: GenerateContentResponse, requestedModel: string): LlmResponse {
  const candidate = res.candidates?.[0];
  let text = '';
  const toolCalls: ToolCall[] = [];
  for (const part of candidate?.content?.parts ?? []) {
    if (part.thought) continue;
    if (typeof part.text === 'string') text += part.text;
    const call = part.functionCall;
    if (call?.name) toolCalls.push({ id: call.id || newId('call'), name: call.name, args: isPlainObject(call.args) ? call.args : {} });
  }
  return {
    text,
    toolCalls,
    stop: stopReason(res, toolCalls.length > 0),
    model: servedModel(res.modelVersion, requestedModel),
    usage: usageOf(res.usageMetadata),
    citations: groundingCitations(candidate?.groundingMetadata),
  };
}

function stopReason(res: GenerateContentResponse, hasToolCalls: boolean): StopReason {
  const candidate = res.candidates?.[0];
  if (!candidate) return res.promptFeedback?.blockReason ? 'blocked' : 'other';
  const reason = candidate.finishReason;
  if (reason && BLOCKED_REASONS.has(reason)) return 'blocked';
  if (hasToolCalls) return 'tool_calls';
  if (reason === 'MAX_TOKENS') return 'max_tokens';
  return reason === undefined || reason === 'STOP' ? 'end' : 'other';
}

/** `modelVersion` names the model that actually answered an alias; ignore anything that is not a model id. */
function servedModel(version: string | undefined, requested: string): string {
  const id = version ? bareId(version.trim()) : '';
  return /^(gemini|gemma)-[a-z0-9.-]+$/i.test(id) ? id : requested;
}

/** Google Search tool results (retrieved tokens) are not billed, so `toolUsePromptTokenCount` is left out. */
function usageOf(meta: GenerateContentResponseUsageMetadata | undefined): Usage {
  if (!meta) return { ...ZERO_USAGE };
  const inputTokens = meta.promptTokenCount ?? 0;
  return {
    inputTokens,
    cachedInputTokens: Math.min(inputTokens, meta.cachedContentTokenCount ?? 0),
    cacheWriteTokens: 0,
    outputTokens: (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0),
    costUsd: 0,
  };
}

function groundingCitations(meta: GroundingMetadata | undefined): Citation[] {
  const out = new Map<string, Citation>();
  for (const chunk of meta?.groundingChunks ?? []) {
    const url = chunk.web?.uri;
    if (!url || !/^https?:\/\//i.test(url) || out.has(url)) continue;
    out.set(url, { url, title: chunk.web?.title?.trim() || hostOf(url) || url });
  }
  return [...out.values()];
}

// ───────────────────────────────────────────────────────────── deep research (Interactions API)

function progressNote(step: Interactions.Step): string | null {
  if (step.type === 'thought') {
    const summary = (step.summary ?? []).map((c) => (c.type === 'text' ? c.text : '')).join(' ').replace(/\s+/g, ' ').trim();
    return summary ? truncate(summary, 300) : null;
  }
  if (step.type === 'google_search_call') {
    const queries = step.arguments.queries ?? [];
    return queries.length ? truncate(`Searching: ${queries.join('; ')}`, 300) : null;
  }
  if (step.type === 'url_context_call') {
    const urls = step.arguments.urls ?? [];
    return urls.length ? truncate(`Reading: ${urls.join(', ')}`, 300) : null;
  }
  return null;
}

function outputTexts(interaction: Interactions.Interaction): Interactions.TextContent[] {
  const texts: Interactions.TextContent[] = [];
  for (const step of interaction.steps ?? []) {
    if (step.type !== 'model_output') continue;
    for (const content of step.content ?? []) if (content.type === 'text') texts.push(content);
  }
  return texts;
}

function reportText(interaction: Interactions.Interaction): string {
  const sdkText = interaction.output_text?.trim();
  if (sdkText) return sdkText;
  return outputTexts(interaction)
    .map((c) => c.text)
    .join('')
    .trim();
}

function researchCitations(interaction: Interactions.Interaction, report: string): Citation[] {
  const out = new Map<string, Citation>();
  const add = (url: string | undefined, title: string | undefined) => {
    if (!url || !/^https?:\/\//i.test(url) || out.has(url)) return;
    out.set(url, { url, title: title?.trim() || hostOf(url) || url });
  };
  for (const content of outputTexts(interaction)) {
    for (const note of content.annotations ?? []) if (note.type === 'url_citation') add(note.url, note.title);
  }
  if (out.size === 0) {
    for (const match of report.matchAll(/\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/g)) add(match[2], match[1]);
  }
  return [...out.values()];
}

function interactionUsage(usage: Interactions.Interaction['usage']): Usage {
  if (!usage) return { ...ZERO_USAGE };
  const inputTokens = (usage.total_input_tokens ?? 0) + (usage.total_tool_use_tokens ?? 0);
  return {
    inputTokens,
    cachedInputTokens: Math.min(inputTokens, usage.total_cached_tokens ?? 0),
    cacheWriteTokens: 0,
    outputTokens: (usage.total_output_tokens ?? 0) + (usage.total_thought_tokens ?? 0),
    costUsd: 0,
  };
}

// ───────────────────────────────────────────────────────────── model list

function toModelInfo(model: Model): ModelInfo | null {
  const id = bareId(model.name ?? '');
  if (!id || !(model.supportedActions ?? []).includes('generateContent')) return null;
  if (!(id.startsWith('gemini-') || id.startsWith('nano-banana')) || NOT_CHAT_MODEL.test(id)) return null;
  const image = IMAGE_MODEL.test(id);
  return {
    id,
    label: model.displayName?.trim() || id,
    provider: 'google',
    vision: true,
    tools: !image,
    image,
    contextWindow: model.inputTokenLimit ?? null,
  };
}

const ALIASES = ['gemini-pro-latest', 'gemini-flash-latest', 'gemini-flash-lite-latest'];
const TIERS: Record<string, number> = { carbon: 0, pro: 0, neon: 1, argon: 2, hydrogen: 3, flash: 4, 'flash-lite': 5 };

/** Sort key: aliases, then text models newest generation and strongest tier first, then image models. */
function rank(id: string): number[] {
  const alias = ALIASES.indexOf(id);
  if (alias >= 0) return [0, alias, 0, 0];
  const preview = /preview|exp/.test(id) ? 1 : 0;
  if (IMAGE_MODEL.test(id)) return [2, id === GOOGLE_DEFAULTS.image ? 0 : 1, preview, 0];
  const match = /^gemini-(\d+(?:\.\d+)?)-([a-z]+(?:-lite)?)/.exec(id);
  return [1, -(match ? Number(match[1]) : 0), match ? (TIERS[match[2] ?? ''] ?? 6) : 6, preview];
}

function compareModels(a: ModelInfo, b: ModelInfo): number {
  const ka = rank(a.id);
  const kb = rank(b.id);
  for (let i = 0; i < ka.length; i++) {
    const diff = (ka[i] ?? 0) - (kb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.id.localeCompare(a.id);
}

// ───────────────────────────────────────────────────────────── errors

function bareId(model: string): string {
  return model.replace(/^models\//, '');
}

/** Pulls `{error:{message,status,details[].reason}}` out of an SDK error message that embeds the JSON body. */
function googleErrorDetail(raw: string): { message: string; reason: string; retryDelay?: string } {
  const start = raw.indexOf('{');
  if (start >= 0) {
    try {
      const body: unknown = JSON.parse(raw.slice(start));
      const error = isPlainObject(body) && isPlainObject(body.error) ? body.error : null;
      if (error) {
        const details = Array.isArray(error.details) ? error.details : [];
        const reason = details.map((d) => (isPlainObject(d) && typeof d.reason === 'string' ? d.reason : '')).find(Boolean);
        const status = typeof error.status === 'string' ? error.status : '';
        // google.rpc.RetryInfo on a 429 says how long to back off ("40s").
        const retryDelay = details.map((d) => (isPlainObject(d) && typeof d.retryDelay === 'string' ? d.retryDelay : '')).find(Boolean);
        return { message: typeof error.message === 'string' ? error.message : raw, reason: reason ?? status, retryDelay };
      }
    } catch {
      // not JSON: use the raw message
    }
  }
  // Interactions API errors arrive as "<status> <message>"; the status is reported separately.
  return { message: raw.replace(/^\d{3}\s+/, ''), reason: '' };
}

function statusOf(err: unknown): number | undefined {
  if (!isPlainObject(err) && !(err instanceof Error)) return undefined;
  const record = err as unknown as Record<string, unknown>;
  const status = typeof record.status === 'number' ? record.status : record.statusCode;
  return typeof status === 'number' && status > 0 ? status : undefined;
}

/** Converts SDK/HTTP/network failures into LlmError kinds; never includes request content or the key. */
function toLlmError(err: unknown, signal?: AbortSignal): LlmError {
  if (err instanceof LlmError) return err;
  if (signal?.aborted) return new LlmError('google', 'aborted', 'The request was aborted');
  const status = statusOf(err);
  const { message: detail, reason, retryDelay } = googleErrorDetail(errorMessage(err));
  const message = truncate(`Gemini API${status ? ` ${status}` : ''}: ${detail.trim() || 'request failed'}`, 500);
  if (status !== undefined) {
    if (status === 401 || status === 403) return new LlmError('google', 'auth', message, status);
    if (status === 402) return new LlmError('google', 'auth', `${message} (billing: add credits to the Google AI Studio project)`, status);
    if (status === 429) return new LlmError('google', 'rate_limit', message, status, { retryAfterMs: durationToMs(retryDelay) });
    if (status === 408 || status === 499) return new LlmError('google', 'network', message, status);
    if (status >= 500) return new LlmError('google', 'overloaded', message, status);
    if (reason === 'API_KEY_INVALID' || /api key (not valid|expired|invalid)/i.test(detail)) {
      return new LlmError('google', 'auth', message, status);
    }
    if (/token count.*exceeds|exceeds the maximum number of tokens|context (window|length)|too many tokens|input is too long/i.test(detail)) {
      return new LlmError('google', 'context_length', message, status);
    }
    return new LlmError('google', 'invalid_request', message, status);
  }
  const name = err instanceof Error ? err.name : '';
  if (/Abort|Timeout/i.test(name)) return new LlmError('google', 'network', `Gemini API request timed out: ${truncate(detail, 300)}`);
  if (/Connection/i.test(name) || (err instanceof TypeError && /fetch failed|network|socket|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT/i.test(detail))) {
    return new LlmError('google', 'network', message);
  }
  return new LlmError('google', 'unknown', message);
}
