import type { ZodType } from 'zod';
import type { LiveClientMessage } from '../shared/api';
import type {
  AgentStatus,
  AiStatus,
  BrowserControl,
  BrowserStatus,
  ModelChoice,
  ModelInfo,
  ModelRole,
  ProviderId,
  ProviderStatus,
  TabInfo,
} from '../shared/types';
import type { Supervisor } from '../server/agent/types';
import type { Config } from '../server/config';
import type {
  ActionResult,
  BrowserController,
  ClickTarget,
  LiveViewer,
  PageElement,
  PageSnapshot,
  ScrollOptions,
  TypeOptions,
  UploadFile,
} from '../server/browser/types';
import type { Deps, IngestService, MarketingService, ResearchService } from '../server/deps';
import type {
  Brain,
  CallMeta,
  Capability,
  Citation,
  DeepResearchRequest,
  DeepResearchResult,
  ImageRequest,
  ImageResult,
  LlmRequest,
  LlmResponse,
  ToolCall,
  VideoRequest,
} from '../server/llm/types';
import { preferenceOf } from '../server/llm/providers';
import { ZERO_USAGE } from '../server/llm/types';
import { NoProviderError } from '../server/util/errors';
import { createLogger } from '../server/util/log';
import { extractJson, newId } from '../server/util/misc';
import { createTestBase, type TestBase } from './helpers';

// ───────────────────────────────────────────────────────────── FakeBrain

type BrainRequest = Omit<LlmRequest, 'model'>;
export type Responder = (meta: CallMeta, req: BrainRequest) => Partial<LlmResponse> | Promise<Partial<LlmResponse>>;

/**
 * Scripted Brain. Queue responses with enqueue*(); each call() consumes one. When the queue is empty
 * `fallback` answers (default: plain text "ok"). Every call is recorded in `calls`.
 *
 *   brain.enqueueTool('navigate', { url: 'https://a.test', note: 'open site' });
 *   brain.enqueueTool('finish', { status: 'done', summary: 'did it' });
 *   brain.enqueueJson({ tasks: [] });          // consumed by brain.json(...)
 */
export class FakeBrain implements Brain {
  calls: { meta: CallMeta; req: BrainRequest }[] = [];
  queue: Responder[] = [];
  fallback: Responder = () => ({ text: 'ok' });
  providerList: ProviderId[] = ['google'];
  capabilities: Record<Capability, boolean> = { search: true, image: true, video: true, deepResearch: true };
  spent = 0;
  costPerCall = 0.001;
  /** Set to make every call throw (e.g. new BudgetExceededError()). */
  failWith: Error | null = null;
  searchAnswer: { answer: string; citations: Citation[] } = { answer: 'search answer', citations: [{ url: 'https://example.com/a', title: 'Example A' }] };

  enqueue(...responders: (Responder | Partial<LlmResponse>)[]): this {
    for (const r of responders) this.queue.push(typeof r === 'function' ? r : () => r);
    return this;
  }
  enqueueText(text: string): this {
    return this.enqueue({ text });
  }
  /** One response containing a single tool call. */
  enqueueTool(name: string, args: Record<string, unknown> = {}): this {
    return this.enqueue({ toolCalls: [{ id: newId('call'), name, args }], stop: 'tool_calls' });
  }
  /** One response containing several tool calls. */
  enqueueTools(calls: { name: string; args?: Record<string, unknown> }[]): this {
    const toolCalls: ToolCall[] = calls.map((c) => ({ id: newId('call'), name: c.name, args: c.args ?? {} }));
    return this.enqueue({ toolCalls, stop: 'tool_calls' });
  }
  enqueueJson(value: unknown): this {
    return this.enqueue({ text: JSON.stringify(value) });
  }

  async providers(): Promise<ProviderId[]> {
    return this.providerList;
  }
  async status(): Promise<ProviderStatus[]> {
    return (['anthropic', 'openai', 'google'] as ProviderId[]).map((id) => ({
      id,
      label: id,
      configured: this.providerList.includes(id),
      source: this.providerList.includes(id) ? 'app' : null,
      keyHint: this.providerList.includes(id) ? '1234' : null,
      lastError: null,
      defaults: { agent: `${id}-agent`, fast: `${id}-fast` },
      preference: preferenceOf(id),
    }));
  }
  async aiStatus(): Promise<AiStatus> {
    const active = this.providerList.length ? 'keys' : null;
    return { chosen: null, active, replit: { available: false, providers: [], onReplit: false }, keys: { providers: [...this.providerList] }, borrowed: {}, unavailable: [], notes: [] };
  }
  async resolve(role: ModelRole): Promise<ModelChoice | null> {
    const p = this.providerList[0];
    return p ? { provider: p, model: `${p}-${role}` } : null;
  }
  async call(meta: CallMeta, req: BrainRequest): Promise<LlmResponse & { provider: ProviderId }> {
    if (this.failWith) throw this.failWith;
    const provider = this.providerList[0];
    if (!provider) throw new NoProviderError();
    this.calls.push({ meta, req });
    const responder = this.queue.shift() ?? this.fallback;
    const partial = await responder(meta, req);
    this.spent += this.costPerCall;
    const toolCalls = partial.toolCalls ?? [];
    return {
      text: partial.text ?? '',
      toolCalls,
      stop: partial.stop ?? (toolCalls.length ? 'tool_calls' : 'end'),
      model: partial.model ?? `${provider}-${meta.role}`,
      usage: partial.usage ?? { ...ZERO_USAGE, inputTokens: 1000, outputTokens: 100, costUsd: this.costPerCall },
      citations: partial.citations ?? [],
      provider,
    };
  }
  async json<T>(meta: CallMeta, req: Omit<LlmRequest, 'model' | 'json' | 'tools' | 'requireTool'>, schema: ZodType<T>): Promise<T> {
    const res = await this.call(meta, { ...req, json: true });
    return schema.parse(extractJson(res.text));
  }
  async can(capability: Capability): Promise<boolean> {
    return this.capabilities[capability] && this.providerList.length > 0;
  }
  async search(): Promise<{ answer: string; citations: Citation[] }> {
    if (!this.capabilities.search) throw new NoProviderError('no search');
    return this.searchAnswer;
  }
  async image(_meta: Omit<CallMeta, 'role'>, _req: Omit<ImageRequest, 'model'>): Promise<ImageResult> {
    if (!this.capabilities.image) throw new NoProviderError('no image model');
    // 1x1 PNG
    const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    return { mime: 'image/png', data, model: 'fake-image', usage: { ...ZERO_USAGE } };
  }
  async video(_meta: Omit<CallMeta, 'role'>, req: Omit<VideoRequest, 'model'>): Promise<LlmResponse> {
    if (!this.capabilities.video) throw new NoProviderError('no video model');
    return { text: `video notes for ${req.url}`, toolCalls: [], stop: 'end', model: 'fake-video', usage: { ...ZERO_USAGE }, citations: [] };
  }
  async deepResearch(_meta: Omit<CallMeta, 'role'>, req: DeepResearchRequest): Promise<DeepResearchResult> {
    if (!this.capabilities.deepResearch) throw new NoProviderError('no deep research');
    req.onProgress?.('researching');
    return { report: `report on ${req.question}`, citations: [{ url: 'https://example.com/r', title: 'R' }], usage: { ...ZERO_USAGE }, model: 'fake-research' };
  }
  async setKey(provider: ProviderId): Promise<ProviderStatus> {
    if (!this.providerList.includes(provider)) this.providerList.push(provider);
    return (await this.status()).find((s) => s.id === provider)!;
  }
  async removeKey(provider: ProviderId): Promise<ProviderStatus> {
    this.providerList = this.providerList.filter((p) => p !== provider);
    return (await this.status()).find((s) => s.id === provider)!;
  }
  async models(provider: ProviderId): Promise<ModelInfo[]> {
    return [{ id: `${provider}-agent`, label: `${provider} agent`, provider, vision: true, tools: true }];
  }
  async spentToday(): Promise<number> {
    return this.spent;
  }
  invalidate(): void {}
}

// ───────────────────────────────────────────────────────────── FakeBrowser

export interface FakePage {
  title: string;
  /** Elements without index; indexes are assigned in order starting at 1. `attrs.href` makes a click navigate. */
  elements?: Omit<PageElement, 'index' | 'x' | 'y' | 'inViewport'>[];
  text?: string;
  flags?: string[];
}

/**
 * In-memory BrowserController. Register pages with `pages[url] = {...}`; every action is recorded in `actions`.
 * Clicking an element whose attrs.href is set navigates there. Typed values are kept in `values[index]`.
 */
export class FakeBrowser implements BrowserController {
  pages: Record<string, FakePage> = { 'about:blank': { title: '' } };
  url = 'about:blank';
  actions: { action: string; args: unknown }[] = [];
  values: Record<number, string> = {};
  uploads: { index: number; file: UploadFile }[] = [];
  running = false;
  notices: string[] = [];
  /** Return a result to override the default behaviour of an action. */
  onAction: ((action: string, args: any) => ActionResult | void) | null = null;
  private _control: BrowserControl = 'agent';
  private waiters: (() => void)[] = [];
  private viewers = new Set<LiveViewer>();
  private statusListeners = new Set<(s: BrowserStatus) => void>();

  private page(): FakePage {
    return this.pages[this.url] ?? { title: 'Not found', text: 'ERR_NAME_NOT_RESOLVED', flags: ['error-page'] };
  }
  private elements(): PageElement[] {
    return (this.page().elements ?? []).map((e, i) => ({ ...e, index: i + 1, x: 100, y: 40 * (i + 1), inViewport: true }));
  }
  private record(action: string, args: unknown, fallback: () => ActionResult): ActionResult {
    this.actions.push({ action, args });
    return this.onAction?.(action, args) ?? fallback();
  }
  private emitStatus(): void {
    const s = this.status();
    for (const fn of this.statusListeners) fn(s);
    for (const v of this.viewers) v.onStatus(s);
  }

  async ensureStarted(): Promise<void> {
    this.running = true;
  }
  async stop(): Promise<void> {
    this.running = false;
  }
  async restart(): Promise<void> {
    this.running = true;
  }
  status(): BrowserStatus {
    return {
      running: this.running,
      mode: 'local',
      control: this._control,
      url: this.url,
      title: this.page().title,
      tabs: [{ id: 'tab1', title: this.page().title, url: this.url, active: true }],
      viewport: { width: 1280, height: 800 },
      viewers: this.viewers.size,
      lastError: null,
      stateSavedAt: null,
    };
  }
  async saveState(): Promise<void> {}
  async clearState(): Promise<void> {
    this.url = 'about:blank';
  }

  async observe(opts: { screenshot?: boolean } = {}): Promise<PageSnapshot> {
    this.running = true;
    const elements = this.elements();
    const notices = this.notices;
    this.notices = [];
    return {
      tabId: 'tab1',
      url: this.url,
      title: this.page().title,
      viewport: { width: 1280, height: 800 },
      scroll: { x: 0, y: 0, pageHeight: 800, atBottom: true },
      elements,
      elementsText: elements
        .map((e) => `[${e.index}] <${e.tag}${Object.entries(e.attrs).map(([k, v]) => ` ${k}=${JSON.stringify(v)}`).join('')}> ${JSON.stringify(e.name)}`)
        .join('\n'),
      omittedElements: 0,
      textExcerpt: this.page().text ?? '',
      flags: this.page().flags ?? [],
      notices,
      tabs: [{ id: 'tab1', title: this.page().title, url: this.url, active: true }],
      screenshot: opts.screenshot === false ? null : { mime: 'image/jpeg', data: '/9j/4AAQSkZJRg==', width: 1280, height: 800 },
    };
  }
  async readPage(): Promise<{ url: string; title: string; text: string; totalChars: number }> {
    const text = this.page().text ?? '';
    return { url: this.url, title: this.page().title, text, totalChars: text.length };
  }
  async screenshot(): Promise<{ mime: 'image/jpeg'; data: Buffer }> {
    return { mime: 'image/jpeg', data: Buffer.from('/9j/4AAQSkZJRg==', 'base64') };
  }

  async navigate(url: string): Promise<ActionResult> {
    return this.record('navigate', { url }, () => {
      this.url = url;
      this.values = {};
      this.emitStatus();
      return this.pages[url] ? { ok: true, message: `Opened ${url}` } : { ok: false, message: `Could not load ${url}` };
    });
  }
  async click(target: ClickTarget): Promise<ActionResult> {
    return this.record('click', target, () => {
      if (target.index === undefined) return { ok: true, message: `Clicked at (${target.x},${target.y})` };
      const el = this.elements().find((e) => e.index === target.index);
      if (!el) return { ok: false, message: `No element [${target.index}] on this page` };
      const href = el.attrs.href;
      if (href) {
        this.url = href;
        this.values = {};
        this.emitStatus();
        return { ok: true, message: `Clicked [${el.index}] "${el.name}" and the page navigated to ${href}` };
      }
      return { ok: true, message: `Clicked [${el.index}] "${el.name}"`, point: { x: el.x, y: el.y } };
    });
  }
  async type(opts: TypeOptions): Promise<ActionResult> {
    return this.record('type', opts, () => {
      const el = opts.index === undefined ? undefined : this.elements().find((e) => e.index === opts.index);
      if (opts.index !== undefined && !el) return { ok: false, message: `No element [${opts.index}] on this page` };
      if (el?.sensitive === 'payment' && !opts.allowPayment) return { ok: false, message: 'This is a payment field. Ask the owner for approval first.' };
      if (opts.index !== undefined) this.values[opts.index] = (opts.clear === false ? (this.values[opts.index] ?? '') : '') + opts.text;
      return { ok: true, message: `Typed into [${opts.index ?? 'focused element'}]` };
    });
  }
  async press(keys: string): Promise<ActionResult> {
    return this.record('press', { keys }, () => ({ ok: true, message: `Pressed ${keys}` }));
  }
  async select(index: number, option: string): Promise<ActionResult> {
    return this.record('select', { index, option }, () => {
      this.values[index] = option;
      return { ok: true, message: `Selected "${option}" in [${index}]` };
    });
  }
  async scroll(opts: ScrollOptions): Promise<ActionResult> {
    return this.record('scroll', opts, () => ({ ok: true, message: `Scrolled ${opts.direction}` }));
  }
  async hover(index: number): Promise<ActionResult> {
    return this.record('hover', { index }, () => ({ ok: true, message: `Hovering [${index}]` }));
  }
  async back(): Promise<ActionResult> {
    return this.record('back', {}, () => ({ ok: true, message: 'Went back' }));
  }
  async forward(): Promise<ActionResult> {
    return this.record('forward', {}, () => ({ ok: true, message: 'Went forward' }));
  }
  async reload(): Promise<ActionResult> {
    return this.record('reload', {}, () => ({ ok: true, message: 'Reloaded' }));
  }
  async wait(seconds: number): Promise<ActionResult> {
    return this.record('wait', { seconds }, () => ({ ok: true, message: `Waited ${seconds}s` }));
  }
  async listTabs(): Promise<TabInfo[]> {
    return this.status().tabs;
  }
  async newTab(url?: string): Promise<ActionResult> {
    return this.record('newTab', { url }, () => {
      if (url) this.url = url;
      return { ok: true, message: 'Opened a new tab' };
    });
  }
  async switchTab(id: string): Promise<ActionResult> {
    return this.record('switchTab', { id }, () => ({ ok: true, message: `Switched to ${id}` }));
  }
  async closeTab(id: string): Promise<ActionResult> {
    return this.record('closeTab', { id }, () => ({ ok: true, message: `Closed ${id}` }));
  }
  async upload(index: number, file: UploadFile): Promise<ActionResult> {
    return this.record('upload', { index, name: file.name }, () => {
      this.uploads.push({ index, file });
      return { ok: true, message: `Attached ${file.name}` };
    });
  }

  control(): BrowserControl {
    return this._control;
  }
  setControl(control: BrowserControl): void {
    this._control = control;
    if (control === 'agent') {
      const w = this.waiters;
      this.waiters = [];
      for (const fn of w) fn();
    }
    this.emitStatus();
  }
  waitForAgentTurn(signal?: AbortSignal): Promise<void> {
    if (this._control === 'agent') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }
  addViewer(viewer: LiveViewer): () => void {
    this.viewers.add(viewer);
    viewer.onStatus(this.status());
    return () => this.viewers.delete(viewer);
  }
  async handleViewerMessage(msg: LiveClientMessage): Promise<void> {
    this.actions.push({ action: `viewer:${msg.type}`, args: msg });
    if (msg.type === 'control') this.setControl(msg.control);
  }
  onStatus(fn: (status: BrowserStatus) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }
}

// ───────────────────────────────────────────────────────────── stub services + supervisor

export function createStubSupervisor(): Supervisor & { ownerMessages: unknown[]; closedHelp: unknown[]; wakes: number } {
  const status: AgentStatus = {
    phase: 'idle',
    detail: 'stub',
    enabled: true,
    currentRun: null,
    currentTask: null,
    control: 'agent',
    spentTodayUsd: 0,
    dailyBudgetUsd: 10,
    nextWakeAt: null,
    lastError: null,
    openHelp: 0,
  };
  const s = {
    ownerMessages: [] as unknown[],
    closedHelp: [] as unknown[],
    wakes: 0,
    start() {},
    async shutdown() {},
    async enable() {
      status.enabled = true;
      return status;
    },
    async disable() {
      status.enabled = false;
      status.phase = 'stopped';
      return status;
    },
    async stopRun() {
      return status;
    },
    wake() {
      s.wakes++;
    },
    async status() {
      return status;
    },
    onOwnerMessage(m: unknown) {
      s.ownerMessages.push(m);
    },
    async onHelpClosed(h: unknown) {
      s.closedHelp.push(h);
    },
  };
  return s;
}

export interface TestDeps extends Deps {
  brain: FakeBrain;
  browser: FakeBrowser;
  base: TestBase;
  close(): Promise<void>;
}

/**
 * A complete Deps for tests: real in-memory database/repos/bus/settings, FakeBrain, FakeBrowser and simple stub
 * services. Replace any member with the real implementation under test, e.g.
 *   const deps = await createTestDeps();
 *   deps.marketing = createMarketingService({ ...deps });
 */
export async function createTestDeps(overrides: Partial<Config> = {}): Promise<TestDeps> {
  const base = await createTestBase(overrides);
  const brain = new FakeBrain();
  const browser = new FakeBrowser();
  const publicBaseUrl = () => base.config.publicBaseUrl ?? 'http://localhost:5000';

  const research: ResearchService = {
    async search(_meta, query) {
      return { answer: `answer about ${query}`, results: [{ title: 'Result', url: 'https://example.com/result', snippet: 'snippet' }] };
    },
    async fetchPage(url) {
      return { url, title: 'Fetched page', text: `text of ${url}`, truncated: false };
    },
    async youtube(_meta, url, question) {
      return `notes on ${url}: ${question}`;
    },
    async deepResearch(_meta, question, opts) {
      opts?.onProgress?.('working');
      return { report: `deep report on ${question}`, citations: [{ url: 'https://example.com/deep', title: 'Deep' }] };
    },
  };

  const marketing: MarketingService = {
    async savePage(input) {
      const slug = input.slug ?? 'page';
      const existing = await base.repos.pages.getBySlug(slug);
      const page = existing
        ? (await base.repos.pages.update(existing.id, { title: input.title, html: input.html, status: input.publish ? 'published' : existing.status }))!
        : await base.repos.pages.create({ campaignId: input.campaignId, slug, title: input.title, html: input.html, status: input.publish ? 'published' : 'draft' });
      const { html: _html, ...rest } = page;
      return rest;
    },
    async renderPage(slug) {
      const page = await base.repos.pages.getBySlug(slug);
      return page && page.status === 'published' ? { html: page.html, headers: {} } : null;
    },
    async submitLead(slug, fields) {
      const page = await base.repos.pages.getBySlug(slug);
      if (!page) return null;
      return base.repos.leads.create({ campaignId: page.campaignId, name: String(fields.name ?? ''), email: String(fields.email ?? ''), source: slug });
    },
    async createLink(input) {
      return base.repos.links.create(input);
    },
    async resolveLink(code) {
      const link = await base.repos.links.getByCode(code);
      return link ? link.targetUrl : null;
    },
    async recordConversion(input) {
      return base.repos.conversions.add(input);
    },
    async generateImage(_meta, input) {
      const img = await brain.image({}, { prompt: input.prompt });
      const file = await base.repos.files.create({ campaignId: input.campaignId, name: input.name ?? 'image.png', mime: img.mime, kind: 'asset', isPublic: true, data: img.data });
      return { ...file, url: `${publicBaseUrl()}/f/${file.id}/${file.name}` };
    },
    fileUrl(file) {
      return `${publicBaseUrl()}/f/${file.id}/${encodeURIComponent(file.name)}`;
    },
  };

  const ingest: IngestService = {
    async ingestFile(campaignId, file) {
      const isText = /^text\//.test(file.mime);
      return base.repos.files.create({ campaignId, name: file.name, mime: file.mime, data: file.data, textExtract: isText ? file.data.toString('utf8') : null });
    },
    async crawlSite(url) {
      return [{ url, title: 'Home', text: `home page of ${url}` }];
    },
    async buildBrief(_meta, campaign) {
      return {
        name: campaign.name,
        oneLiner: `${campaign.name} one-liner`,
        description: 'A product.',
        category: 'software',
        audience: ['small businesses'],
        painPoints: ['too little time'],
        benefits: ['saves time'],
        features: ['feature A'],
        pricing: '$49/month',
        offer: '14-day free trial',
        proof: [],
        objections: [],
        differentiators: [],
        tone: 'friendly',
        keywords: ['time saving'],
        constraints: [],
        unknowns: [],
      };
    },
  };

  const deps: TestDeps = {
    ...base,
    base,
    brain,
    browser,
    research,
    marketing,
    ingest,
    supervisor: createStubSupervisor(),
    publicBaseUrl,
    log: createLogger('test'),
    close: () => base.close(),
  };
  return deps;
}
