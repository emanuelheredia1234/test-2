import type { AiSource, ModelInfo, ModelRole, ProviderId } from '../../shared/types';
import { REPLIT_DEFAULTS } from '../../server/llm/replit';
import {
  LlmError,
  type Citation,
  type DeepResearchRequest,
  type DeepResearchResult,
  type ImageRequest,
  type ImageResult,
  type LlmErrorKind,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type ProviderFactory,
  type StopReason,
  type Usage,
  type VideoRequest,
} from '../../server/llm/types';

/**
 * A scripted stand-in for a model vendor. It is installed through RuntimeOptions.testing.llmFactories, so the real
 * brain (role resolution, budget, usage rows with prices, retries, fallback, key storage) runs on top of it.
 *
 * Every request is recorded (`calls`). Answers come from a queue of handlers: a request takes the FIRST queued handler
 * of its kind whose `match` accepts it (handlers without `match` accept any request of their kind). A request no
 * handler accepts gets a harmless default answer and is listed in `unscripted`, so a test can assert that nothing
 * unexpected was asked. Handler exceptions are recorded in `scriptErrors` and surface as a non-retryable LlmError.
 *
 *   llm.step('open the site', (v) => ({ calls: [{ name: 'navigate', args: { url } }] }), { match: (v) => v.runKind === 'task' });
 *   llm.step('sign up', (v) => ({ calls: [{ name: 'click', args: { index: v.element(/link "Sign up"/) } }] }));
 *   llm.json('brief', { name: 'Larkspur', ... }, { match: (v) => v.system.includes('product brief') });
 *   llm.fail('tools', 'overloaded', 'busy');            // the next tool request throws LlmError('overloaded')
 */

/** What a request asks for: tool calling, a JSON value, a web search answer or plain text. */
export type CallKind = 'tools' | 'json' | 'search' | 'text';

export interface RecordedCall {
  seq: number;
  at: number;
  kind: CallKind;
  /** The request as the adapter received it (without the abort signal). */
  req: Omit<LlmRequest, 'signal'>;
  /** Name of the handler that answered, or null for an unscripted default answer. */
  handler: string | null;
  /** Which adapter instance got it: one built with the owner's key, or one built for Replit's gateway. */
  via: AiSource;
}

/** One adapter build: through Replit's gateway (with its address) or with an own key. */
export interface AdapterBuild {
  via: AiSource;
  baseUrl: string | null;
  keyLength: number;
}

export interface ScriptedToolCall {
  name: string;
  args?: Record<string, unknown>;
}

export interface ScriptedReply {
  text?: string;
  calls?: ScriptedToolCall[];
  stop?: StopReason;
  usage?: Partial<Usage>;
  citations?: Citation[];
}

/** Read-only view of a request with helpers to find things in the page snapshot the loop sent. */
export class RequestView {
  readonly kind: CallKind;
  readonly system: string;
  readonly stable: string[];
  /** All text parts joined (the volatile part: step header, previous results, owner messages, page state). */
  readonly text: string;
  readonly tools: string[];

  constructor(readonly req: Omit<LlmRequest, 'signal'>) {
    this.kind = kindOf(req);
    this.system = req.system;
    this.stable = req.stable ?? [];
    this.text = req.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
    this.tools = (req.tools ?? []).map((t) => t.name);
  }

  /** Everything the model was shown as text: system, stable blocks and volatile text. */
  get allText(): string {
    return [this.system, ...this.stable, this.text].join('\n');
  }

  hasTool(name: string): boolean {
    return this.tools.includes(name);
  }

  get hasImage(): boolean {
    return this.req.parts.some((p) => p.type === 'image');
  }

  /** The run kind from the objective block ("onboard", "task", "chat", ...), or null outside the agent loop. */
  get runKind(): string | null {
    return /· kind (\w+) ·/.exec(this.stable[0] ?? '')?.[1] ?? null;
  }

  /** The run title from the objective block. */
  get runTitle(): string | null {
    return /^# This run: (.+)$/m.exec(this.stable[0] ?? '')?.[1]?.trim() ?? null;
  }

  /** "Step n of N" of the agent loop. */
  get step(): number | null {
    const m = /^## Step (\d+) of \d+/m.exec(this.text);
    return m ? Number(m[1]) : null;
  }

  /** The browser URL shown in the page state, or null. */
  get url(): string | null {
    return /^URL: (\S+)/m.exec(this.text)?.[1] ?? null;
  }

  /** The interactive element lines ("[12] button "Sign in" (640,220)") of the page state. */
  elementLines(): { index: number; line: string }[] {
    const section = this.text.split('### Interactive elements')[1]?.split(/\n### |\nA screenshot|\nNo screenshot/)[0] ?? '';
    return section
      .split('\n')
      .map((line) => line.trim())
      .flatMap((line) => {
        const m = /^\[(\d+)\]\s/.exec(line);
        return m ? [{ index: Number(m[1]), line }] : [];
      });
  }

  /** Index of the first element whose line matches; throws (failing the script) when there is none. */
  element(match: RegExp | string): number {
    const test = (line: string) => (typeof match === 'string' ? line.includes(match) : match.test(line));
    const hit = this.elementLines().find((e) => test(e.line));
    if (!hit) {
      const lines = this.elementLines().map((e) => e.line).join('\n');
      throw new Error(`no element matches ${String(match)} on ${this.url ?? '(no page)'}; elements:\n${lines || '(none)'}`);
    }
    return hit.index;
  }

  /** Full text of a result shown under "Results of your previous step" for `tool`, or undefined. */
  previousResult(tool: string): string | undefined {
    const section = this.text.split('## Results of your previous step')[1];
    if (!section) return undefined;
    const blocks = section.split(/\n### \d+\. /).slice(1);
    const block = blocks.find((b) => b.startsWith(`${tool} — `));
    return block?.replace(/^[^\n]*\n/, '').split(/\n## /)[0]?.trim();
  }
}

export interface Handler {
  name: string;
  kind: CallKind;
  match?: (view: RequestView) => boolean;
  reply: (view: RequestView) => ScriptedReply | Promise<ScriptedReply>;
}

type Reply<T> = T | ((view: RequestView) => T | Promise<T>);
type CapReply<T, A> = T | ((req: A) => T | Promise<T>);

export interface ScriptedProviderOptions {
  provider?: ProviderId;
  /** Default model per role (priced by the provider's real price list). */
  defaults?: Partial<Record<ModelRole, string>>;
  /** Which API keys validate (default: keys starting with "sk-"). Rejected keys throw LlmError('auth'). */
  acceptKey?: (key: string) => boolean;
  /** Optional capabilities; each answers from its own queue or with a default result. */
  capabilities?: { image?: boolean; video?: boolean; deepResearch?: boolean };
}

const ANTHROPIC_MODELS: Partial<Record<ModelRole, string>> = { agent: 'claude-opus-5-5', research: 'claude-opus-5-5', fast: 'claude-haiku-5-5' };
/** A 1×1 transparent PNG. */
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
/** Satisfies every structured-output schema the product asks for when nothing better is scripted. */
const DEFAULT_JSON = { memories: [], queries: [] };

function kindOf(req: Omit<LlmRequest, 'signal'>): CallKind {
  if (req.tools && req.tools.length > 0) return 'tools';
  if (req.json) return 'json';
  if (req.webSearch) return 'search';
  return 'text';
}

function estimateUsage(req: Omit<LlmRequest, 'signal'>, outputText: string, extra?: Partial<Usage>): Usage {
  const chars = req.system.length + (req.stable ?? []).join('').length + req.parts.reduce((n, p) => n + (p.type === 'text' ? p.text.length : 1500 * 4), 0);
  return {
    inputTokens: Math.max(1, Math.ceil(chars / 4)),
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: Math.max(20, Math.ceil(outputText.length / 4)),
    costUsd: 0,
    ...extra,
  };
}

export class ScriptedProvider {
  readonly provider: ProviderId;
  readonly calls: RecordedCall[] = [];
  readonly unscripted: RecordedCall[] = [];
  readonly scriptErrors: string[] = [];
  /** How often validate() ran, and how many keys it rejected (keys themselves are never kept). */
  readonly validations = { accepted: 0, rejected: 0 };
  readonly images: ImageRequest[] = [];
  readonly videos: VideoRequest[] = [];
  readonly research: DeepResearchRequest[] = [];
  /** Every adapter the brain built (an own-key build per key, a Replit build per gateway). */
  readonly builds: AdapterBuild[] = [];
  /** Credentials handed to the factory, for "this key never went to that gateway" checks (kept in memory only). */
  readonly credentials: { via: AiSource; key: string }[] = [];
  private queue: Handler[] = [];
  private imageQueue: CapReply<Partial<ImageResult> | LlmError, ImageRequest>[] = [];
  private videoQueue: CapReply<ScriptedReply | LlmError, VideoRequest>[] = [];
  private researchQueue: CapReply<Partial<DeepResearchResult> | LlmError, DeepResearchRequest & { model: string }>[] = [];
  private seq = 0;
  private readonly defaults: Partial<Record<ModelRole, string>>;
  private readonly acceptKey: (key: string) => boolean;
  private readonly caps: NonNullable<ScriptedProviderOptions['capabilities']>;

  constructor(opts: ScriptedProviderOptions = {}) {
    this.provider = opts.provider ?? 'anthropic';
    this.defaults = { ...(opts.defaults ?? (this.provider === 'anthropic' ? ANTHROPIC_MODELS : { agent: 'scripted-agent', fast: 'scripted-fast', research: 'scripted-research' })) };
    this.acceptKey = opts.acceptKey ?? ((key) => key.startsWith('sk-'));
    this.caps = opts.capabilities ?? {};
  }

  /** The factory map to hand to RuntimeOptions.testing.llmFactories. */
  get factories(): Partial<Record<ProviderId, ProviderFactory>> {
    return { [this.provider]: this.factory };
  }

  readonly factory: ProviderFactory = (apiKey, endpoint) => this.instance(apiKey, endpoint?.profile === 'replit' ? 'replit' : 'keys', endpoint?.baseUrl ?? null);

  // ── scripting

  add(handler: Handler): this {
    this.queue.push(handler);
    return this;
  }

  /** One agent-loop step: tool calls (and optional note text). */
  step(name: string, reply: Reply<ScriptedReply | ScriptedToolCall[]>, opts: { match?: Handler['match'] } = {}): this {
    return this.add({
      name,
      kind: 'tools',
      match: opts.match,
      reply: async (v) => {
        const r = typeof reply === 'function' ? await reply(v) : reply;
        return Array.isArray(r) ? { calls: r } : r;
      },
    });
  }

  /** Several steps that only accept requests `match` accepts (e.g. one run). */
  steps(match: Handler['match'], steps: { name: string; reply: Reply<ScriptedReply | ScriptedToolCall[]> }[]): this {
    for (const s of steps) this.step(s.name, s.reply, { match });
    return this;
  }

  /** A structured-output answer (brain.json): the value is sent as JSON text. */
  json(name: string, value: Reply<unknown>, opts: { match?: Handler['match'] } = {}): this {
    return this.add({
      name,
      kind: 'json',
      match: opts.match,
      reply: async (v) => ({ text: JSON.stringify(typeof value === 'function' ? await (value as (v: RequestView) => unknown)(v) : value) }),
    });
  }

  /** A plain text answer (or a web-search answer with citations for kind 'search'). */
  text(name: string, value: Reply<ScriptedReply>, opts: { match?: Handler['match']; kind?: 'text' | 'search' } = {}): this {
    return this.add({ name, kind: opts.kind ?? 'text', match: opts.match, reply: async (v) => (typeof value === 'function' ? value(v) : value) });
  }

  /** The next request of `kind` (that `match` accepts) throws LlmError(errorKind); `times` requests in a row. */
  fail(kind: CallKind, errorKind: LlmErrorKind, message: string, opts: { match?: Handler['match']; times?: number; status?: number } = {}): this {
    for (let i = 0; i < (opts.times ?? 1); i++) {
      this.add({
        name: `fail:${errorKind}`,
        kind,
        match: opts.match,
        reply: () => {
          throw new LlmError(this.provider, errorKind, message, opts.status);
        },
      });
    }
    return this;
  }

  queueImage(result: CapReply<Partial<ImageResult> | LlmError, ImageRequest>): this {
    this.imageQueue.push(result);
    return this;
  }
  queueVideo(result: CapReply<ScriptedReply | LlmError, VideoRequest>): this {
    this.videoQueue.push(result);
    return this;
  }
  queueDeepResearch(result: CapReply<Partial<DeepResearchResult> | LlmError, DeepResearchRequest & { model: string }>): this {
    this.researchQueue.push(result);
    return this;
  }

  /** Handlers not consumed yet. */
  get pending(): string[] {
    return this.queue.map((h) => h.name);
  }

  /** Recorded requests of a kind, optionally filtered. */
  requests(kind?: CallKind, filter?: (v: RequestView) => boolean): RequestView[] {
    return this.calls.filter((c) => !kind || c.kind === kind).map((c) => new RequestView(c.req)).filter((v) => !filter || filter(v));
  }

  /** Every string the provider was shown (for "this secret never reached a model" assertions). */
  everything(): string {
    return this.calls.map((c) => JSON.stringify({ ...c.req, parts: c.req.parts.map((p) => (p.type === 'text' ? p : { type: 'image' })) })).join('\n');
  }

  // ── the provider

  private instance(apiKey: string, via: AiSource = 'keys', baseUrl: string | null = null): LlmProvider {
    const self = this;
    const id = this.provider;
    this.builds.push({ via, baseUrl, keyLength: apiKey.length });
    this.credentials.push({ via, key: apiKey });
    // Like the real adapters: Replit's defaults through Replit's gateway.
    const defaults = via === 'replit' ? { ...REPLIT_DEFAULTS[id] } : self.defaults;
    const provider: LlmProvider = {
      id,
      call: (req) => self.answer(req, via),
      async listModels(): Promise<ModelInfo[]> {
        return [...new Set(Object.values(self.defaults))].map((m) => ({ id: m, label: m, provider: id, tools: true, vision: true }));
      },
      async validate() {
        if (!self.acceptKey(apiKey)) {
          self.validations.rejected++;
          throw new LlmError(id, 'auth', 'invalid x-api-key', 401);
        }
        self.validations.accepted++;
      },
      defaults: () => ({ ...defaults, ...(self.caps.image ? { image: defaults.image ?? 'scripted-image' } : {}) }),
    };
    if (this.caps.image) provider.generateImage = (req) => this.generateImage(req);
    if (this.caps.video) provider.analyzeVideo = (req) => this.analyzeVideo(req);
    if (this.caps.deepResearch) provider.deepResearch = (req) => this.deepResearch(req);
    return provider;
  }

  private async answer(req: LlmRequest, via: AiSource = 'keys'): Promise<LlmResponse> {
    const { signal, ...recorded } = req;
    if (signal?.aborted) throw new LlmError(this.provider, 'aborted', 'The request was aborted');
    const view = new RequestView(recorded);
    const call: RecordedCall = { seq: ++this.seq, at: Date.now(), kind: view.kind, req: recorded, handler: null, via };
    this.calls.push(call);
    const i = this.queue.findIndex((h) => h.kind === view.kind && (!h.match || safeMatch(h, view)));
    if (i < 0) {
      this.unscripted.push(call);
      return this.defaultAnswer(view);
    }
    const [handler] = this.queue.splice(i, 1);
    call.handler = handler!.name;
    let reply: ScriptedReply;
    try {
      reply = await handler!.reply(view);
    } catch (err) {
      if (err instanceof LlmError) throw err;
      const message = `script handler "${handler!.name}" failed: ${err instanceof Error ? err.message : String(err)}`;
      this.scriptErrors.push(message);
      throw new LlmError(this.provider, 'invalid_request', message, 400);
    }
    return this.toResponse(view, req.model, reply);
  }

  private toResponse(view: RequestView, model: string, reply: ScriptedReply): LlmResponse {
    const toolCalls = (reply.calls ?? []).map((c, i) => ({ id: `call_${this.seq}_${i}`, name: c.name, args: c.args ?? {} }));
    const text = reply.text ?? '';
    return {
      text,
      toolCalls,
      stop: reply.stop ?? (toolCalls.length > 0 ? 'tool_calls' : 'end'),
      model,
      usage: estimateUsage(view.req, text + JSON.stringify(toolCalls), reply.usage),
      citations: reply.citations ?? [],
    };
  }

  private defaultAnswer(view: RequestView): LlmResponse {
    const model = view.req.model;
    if (view.kind === 'tools') {
      const calls = view.hasTool('finish') ? [{ name: 'finish', args: { status: 'done', summary: 'Nothing more to do (unscripted test answer).' } }] : [];
      return this.toResponse(view, model, { text: calls.length ? '' : 'Nothing to do.', calls });
    }
    if (view.kind === 'json') return this.toResponse(view, model, { text: JSON.stringify(DEFAULT_JSON) });
    if (view.kind === 'search') return this.toResponse(view, model, { text: 'No reliable results found.', citations: [] });
    return this.toResponse(view, model, { text: 'OK.' });
  }

  private async generateImage(req: ImageRequest): Promise<ImageResult> {
    this.images.push({ ...req, signal: undefined });
    const next = await resolve(this.imageQueue.shift(), req);
    if (next instanceof LlmError) throw next;
    return { mime: 'image/png', data: TINY_PNG, model: req.model, usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0 }, ...next };
  }

  private async analyzeVideo(req: VideoRequest): Promise<LlmResponse> {
    this.videos.push({ ...req, signal: undefined });
    const next = await resolve(this.videoQueue.shift(), req);
    if (next instanceof LlmError) throw next;
    const view = new RequestView({ model: req.model, system: '', parts: [{ type: 'text', text: req.question }] });
    return this.toResponse(view, req.model, next ?? { text: 'The video shows a product demo (scripted answer).' });
  }

  private async deepResearch(req: DeepResearchRequest & { model: string }): Promise<DeepResearchResult> {
    this.research.push({ ...req, signal: undefined, onProgress: undefined });
    req.onProgress?.('Scripted research is running');
    const next = await resolve(this.researchQueue.shift(), req);
    if (next instanceof LlmError) throw next;
    return {
      report: '# Report\n\nNo findings (scripted default).',
      citations: [],
      usage: { inputTokens: 5000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 2000, costUsd: 0 },
      model: req.model,
      ...next,
    };
  }
}

function safeMatch(h: Handler, view: RequestView): boolean {
  try {
    return h.match!(view);
  } catch {
    return false;
  }
}

async function resolve<T, A>(entry: T | ((arg: A) => T | Promise<T>) | undefined, arg: A): Promise<T | undefined> {
  if (entry === undefined) return undefined;
  return typeof entry === 'function' ? (entry as (arg: A) => T | Promise<T>)(arg) : entry;
}
