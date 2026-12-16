import type {
  AccountEntry,
  AgentEvent,
  AgentStatus,
  AiSource,
  AiStatus,
  AppSettings,
  AppState,
  AuthState,
  BrowserControl,
  BrowserStatus,
  Campaign,
  CampaignStatus,
  ChatMessage,
  Conversion,
  FileMeta,
  HelpRequest,
  LandingPage,
  LandingPageDetail,
  Lead,
  LeadStatus,
  Memory,
  MemoryKind,
  MetricsSummary,
  ModelInfo,
  ProductBrief,
  ProviderId,
  ProviderStatus,
  Run,
  Task,
  TaskStatus,
  TrackedLink,
} from '../../../shared/types';
import { CSRF_HEADER, CSRF_VALUE } from '../../../shared/api';
import type {
  AccountInput,
  ApiError as ApiErrorBody,
  CampaignInput,
  ChangePasswordBody,
  ConversionInput,
  LeadPatch,
  LearnBody,
  LinkInput,
  LoginBody,
  MemoryInput,
  NotifyTestResult,
  PagePreview,
  RunDetail,
  SettingsPatch,
  SetupBody,
  TaskInput,
  UsageSummary,
} from '../../../shared/api';

/** A failed API call. `status` 0 with code "network" means the server could not be reached. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends readonly unknown[] ? T[K] : T[K] extends object ? DeepPartial<T[K]> : T[K];
};
/** PATCH /api/settings body (shared contract): `models.<role>: null` unpins a role. */
export type { SettingsPatch };
export type CampaignPatch = Partial<CampaignInput> & {
  status?: CampaignStatus;
  strategy?: string;
  brief?: ProductBrief | null;
};
export type TaskPatch = Partial<TaskInput> & { status?: TaskStatus };
export type MemoryPatch = Partial<MemoryInput> & { status?: Memory['status'] };
export interface PagePatch {
  title?: string;
  html?: string;
  status?: LandingPage['status'];
}
export type Ok = { ok: true };

export type QueryValue = string | number | boolean | null | undefined | readonly string[];
export type Query = Record<string, QueryValue>;

/** Builds "?a=1&b=x,y" from defined values; arrays are comma-joined (the server splits them). */
export function buildQuery(query?: Query): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      if (value.length) params.set(key, value.join(','));
    } else {
      params.set(key, String(value));
    }
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface RequestOptions {
  body?: unknown;
  form?: FormData;
  query?: Query;
  signal?: AbortSignal;
}

export interface ApiOptions {
  fetch?: typeof fetch;
  /** Called when a protected route answers 401 (the session expired or was revoked). */
  onUnauthorized?: () => void;
  baseUrl?: string;
}

function isApiErrorBody(value: unknown): value is ApiErrorBody {
  return typeof value === 'object' && value !== null && typeof (value as ApiErrorBody).error === 'string';
}

const FRIENDLY: Record<number, string> = {
  401: 'Please sign in again.',
  403: 'That is not allowed.',
  404: 'Not found.',
  413: 'That is too large.',
  429: 'Too many attempts. Wait a few minutes and try again.',
};

export function createApi(options: ApiOptions = {}) {
  const base = options.baseUrl ?? '';

  async function request<T>(method: Method, path: string, opts: RequestOptions = {}): Promise<T> {
    const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (method !== 'GET') headers[CSRF_HEADER] = CSRF_VALUE;
    let body: BodyInit | undefined;
    if (opts.form) {
      body = opts.form;
    } else if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    let res: Response;
    try {
      res = await doFetch(base + path + buildQuery(opts.query), {
        method,
        headers,
        body,
        credentials: 'same-origin',
        signal: opts.signal,
      });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      throw new ApiError(0, 'network', "Can't reach Rainmaker. Check your connection and try again.");
    }
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      // Auth routes answer 401 for a wrong password; only a protected route means "session gone".
      if (res.status === 401 && !path.startsWith('/api/auth/')) options.onUnauthorized?.();
      if (isApiErrorBody(data)) throw new ApiError(res.status, data.code || 'error', data.error);
      throw new ApiError(res.status, res.status === 401 ? 'unauthorized' : 'http', FRIENDLY[res.status] ?? `The server answered ${res.status}.`);
    }
    if (text && data === null) throw new ApiError(res.status, 'bad_response', 'The server sent an unreadable answer.');
    return data as T;
  }

  const get = <T>(path: string, query?: Query, signal?: AbortSignal) => request<T>('GET', path, { query, signal });
  const post = <T>(path: string, body?: unknown) => request<T>('POST', path, { body });
  const patch = <T>(path: string, body: unknown) => request<T>('PATCH', path, { body });
  const put = <T>(path: string, body: unknown) => request<T>('PUT', path, { body });
  const del = (path: string) => request<Ok>('DELETE', path);
  const id = encodeURIComponent;

  return {
    request,
    auth: {
      state: (signal?: AbortSignal) => get<AuthState>('/api/auth/state', undefined, signal),
      setup: (body: SetupBody) => post<AuthState>('/api/auth/setup', body),
      login: (body: LoginBody) => post<AuthState>('/api/auth/login', body),
      logout: () => post<Ok>('/api/auth/logout'),
      changePassword: (body: ChangePasswordBody) => post<Ok>('/api/auth/password', body),
    },
    state: (signal?: AbortSignal) => get<AppState>('/api/state', undefined, signal),
    settings: {
      get: (signal?: AbortSignal) => get<AppSettings>('/api/settings', undefined, signal),
      patch: (body: SettingsPatch) => patch<AppSettings>('/api/settings', body),
      /** Sends a labelled test message to the saved notification webhook. */
      notifyTest: () => post<NotifyTestResult>('/api/settings/notify-test'),
    },
    /** AI calls, tokens and cost per provider, model, role and billing source over the last `days` days. */
    usage: (q: { days?: number } = {}, signal?: AbortSignal) => get<UsageSummary>('/api/usage', q, signal),
    /** Which source pays for the AI (own keys or Replit credits); choose it with settings.patch({ aiSource }). */
    ai: (signal?: AbortSignal) => get<AiStatus>('/api/ai', undefined, signal),
    providers: {
      list: (signal?: AbortSignal) => get<ProviderStatus[]>('/api/providers', undefined, signal),
      setKey: (provider: ProviderId, apiKey: string) => put<ProviderStatus>(`/api/providers/${provider}/key`, { apiKey }),
      removeKey: (provider: ProviderId) => request<ProviderStatus>('DELETE', `/api/providers/${provider}/key`),
      /** The models of the owner's key, or with source 'replit' the models offered through Replit. */
      models: (provider: ProviderId, signal?: AbortSignal, source: AiSource = 'keys') =>
        get<ModelInfo[]>(`/api/providers/${provider}/models`, source === 'replit' ? { source } : undefined, signal),
    },
    agent: {
      enable: () => post<AgentStatus>('/api/agent/enable'),
      disable: () => post<AgentStatus>('/api/agent/disable'),
      stopRun: () => post<AgentStatus>('/api/agent/stop-run'),
      wake: () => post<AgentStatus>('/api/agent/wake'),
    },
    campaigns: {
      list: (signal?: AbortSignal) => get<Campaign[]>('/api/campaigns', undefined, signal),
      create: (body: CampaignInput) => post<Campaign>('/api/campaigns', body),
      get: (campaignId: string, signal?: AbortSignal) => get<Campaign>(`/api/campaigns/${id(campaignId)}`, undefined, signal),
      update: (campaignId: string, body: CampaignPatch) => patch<Campaign>(`/api/campaigns/${id(campaignId)}`, body),
      remove: (campaignId: string) => del(`/api/campaigns/${id(campaignId)}`),
      reonboard: (campaignId: string) => post<Campaign>(`/api/campaigns/${id(campaignId)}/reonboard`),
      files: (campaignId: string, signal?: AbortSignal) =>
        get<FileMeta[]>(`/api/campaigns/${id(campaignId)}/files`, undefined, signal),
      uploadFiles: (campaignId: string, files: readonly File[]) => {
        const form = new FormData();
        for (const file of files) form.append('files', file, file.name);
        return request<FileMeta[]>('POST', `/api/campaigns/${id(campaignId)}/files`, { form });
      },
    },
    files: {
      remove: (fileId: string) => del(`/api/files/${id(fileId)}`),
      downloadUrl: (fileId: string) => `${base}/api/files/${id(fileId)}/download`,
    },
    tasks: {
      list: (q: { campaignId?: string; status?: readonly TaskStatus[]; limit?: number } = {}, signal?: AbortSignal) =>
        get<Task[]>('/api/tasks', q, signal),
      create: (body: TaskInput) => post<Task>('/api/tasks', body),
      update: (taskId: string, body: TaskPatch) => patch<Task>(`/api/tasks/${id(taskId)}`, body),
      remove: (taskId: string) => del(`/api/tasks/${id(taskId)}`),
    },
    runs: {
      list: (q: { campaignId?: string; taskId?: string; limit?: number } = {}, signal?: AbortSignal) =>
        get<Run[]>('/api/runs', q, signal),
      get: (runId: string, signal?: AbortSignal) => get<RunDetail>(`/api/runs/${id(runId)}`, undefined, signal),
    },
    events: {
      list: (q: { afterId?: number; beforeId?: number; campaignId?: string; limit?: number } = {}, signal?: AbortSignal) =>
        get<AgentEvent[]>('/api/events', q, signal),
      streamUrl: () => `${base}/api/events/stream`,
    },
    memories: {
      list: (
        q: { campaignId?: string; kind?: MemoryKind; q?: string; status?: Memory['status'] | 'all'; limit?: number } = {},
        signal?: AbortSignal,
      ) => get<Memory[]>('/api/memories', q, signal),
      create: (body: MemoryInput) => post<Memory>('/api/memories', body),
      update: (memoryId: string, body: MemoryPatch) => patch<Memory>(`/api/memories/${id(memoryId)}`, body),
      remove: (memoryId: string) => del(`/api/memories/${id(memoryId)}`),
    },
    learn: (body: LearnBody) => post<Task>('/api/learn', body),
    help: {
      list: (q: { status?: 'open' | 'all'; campaignId?: string } = {}, signal?: AbortSignal) =>
        get<HelpRequest[]>('/api/help', q, signal),
      resolve: (helpId: string, response: string) => post<HelpRequest>(`/api/help/${id(helpId)}/resolve`, { response }),
      dismiss: (helpId: string) => post<HelpRequest>(`/api/help/${id(helpId)}/dismiss`),
    },
    messages: {
      list: (q: { campaignId?: string; limit?: number } = {}, signal?: AbortSignal) =>
        get<ChatMessage[]>('/api/messages', q, signal),
      send: (body: { campaignId: string | null; content: string }) => post<ChatMessage>('/api/messages', body),
    },
    metrics: (q: { campaignId?: string; days?: number } = {}, signal?: AbortSignal) =>
      get<MetricsSummary>('/api/metrics', q, signal),
    leads: {
      list: (q: { campaignId?: string; status?: LeadStatus; limit?: number } = {}, signal?: AbortSignal) =>
        get<Lead[]>('/api/leads', q, signal),
      update: (leadId: string, body: LeadPatch) => patch<Lead>(`/api/leads/${id(leadId)}`, body),
      remove: (leadId: string) => del(`/api/leads/${id(leadId)}`),
      exportUrl: (campaignId?: string) => `${base}/api/leads/export.csv${buildQuery({ campaignId })}`,
    },
    conversions: {
      create: (body: ConversionInput) => post<Conversion>('/api/conversions', body),
    },
    pages: {
      list: (q: { campaignId?: string } = {}, signal?: AbortSignal) => get<LandingPage[]>('/api/pages', q, signal),
      get: (pageId: string, signal?: AbortSignal) => get<LandingPageDetail>(`/api/pages/${id(pageId)}`, undefined, signal),
      update: (pageId: string, body: PagePatch) => patch<LandingPageDetail>(`/api/pages/${id(pageId)}`, body),
      remove: (pageId: string) => del(`/api/pages/${id(pageId)}`),
      /** A ten-minute address that shows the page (drafts too) without counting a visit or creating leads. */
      preview: (pageId: string) => post<PagePreview>(`/api/pages/${id(pageId)}/preview`),
    },
    links: {
      list: (q: { campaignId?: string } = {}, signal?: AbortSignal) => get<TrackedLink[]>('/api/links', q, signal),
      create: (body: LinkInput) => post<TrackedLink>('/api/links', body),
      remove: (linkId: string) => del(`/api/links/${id(linkId)}`),
    },
    accounts: {
      list: (signal?: AbortSignal) => get<AccountEntry[]>('/api/accounts', undefined, signal),
      create: (body: AccountInput) => post<AccountEntry>('/api/accounts', body),
      update: (accountId: string, body: Partial<AccountInput>) => patch<AccountEntry>(`/api/accounts/${id(accountId)}`, body),
      remove: (accountId: string) => del(`/api/accounts/${id(accountId)}`),
      reveal: (accountId: string) => post<{ username: string; password: string }>(`/api/accounts/${id(accountId)}/reveal`),
    },
    browser: {
      status: (signal?: AbortSignal) => get<BrowserStatus>('/api/browser', undefined, signal),
      restart: () => post<BrowserStatus>('/api/browser/restart'),
      control: (control: BrowserControl) => post<BrowserStatus>('/api/browser/control', { control }),
      clear: () => post<BrowserStatus>('/api/browser/clear'),
    },
  };
}

export type Api = ReturnType<typeof createApi>;

const unauthorizedListeners = new Set<() => void>();

/** Subscribe to "the session is gone" (any protected route answered 401). Returns unsubscribe. */
export function onUnauthorized(fn: () => void): () => void {
  unauthorizedListeners.add(fn);
  return () => unauthorizedListeners.delete(fn);
}

export function notifyUnauthorized(): void {
  for (const fn of unauthorizedListeners) fn();
}

/** The app-wide client. */
export const api = createApi({ onUnauthorized: notifyUnauthorized });

/** A message suitable for a toast or inline error, whatever was thrown. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error && err.name === 'AbortError') return 'Cancelled.';
  if (err instanceof Error) return err.message;
  return 'Something went wrong.';
}
