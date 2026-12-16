/**
 * HTTP + WebSocket contract between the server (server/http) and the dashboard (web/).
 *
 * Conventions
 *  - All JSON API routes live under /api and return `application/json`.
 *  - Errors: non-2xx with body `ApiError`. 401 = not logged in (the SPA shows the login screen).
 *  - Auth is a HttpOnly session cookie. Every non-GET request must send the header `X-Requested-With: rainmaker`
 *    (CSRF guard); the server also checks the Origin header.
 *  - Query parameters are strings; ids are opaque strings.
 *
 * ROUTES (method path → request body → response body)
 *
 *  Auth
 *   GET    /api/auth/state                     → AuthState
 *   POST   /api/auth/setup        SetupBody    → AuthState          (only while no password exists)
 *   POST   /api/auth/login        LoginBody    → AuthState
 *   POST   /api/auth/logout                    → { ok: true }
 *   POST   /api/auth/password     ChangePasswordBody → { ok: true }
 *
 *  App state / settings / providers
 *   GET    /api/state                          → AppState
 *   GET    /api/settings                       → AppSettings
 *   PATCH  /api/settings          SettingsPatch (deep-merged) → AppSettings
 *   POST   /api/settings/notify-test           → NotifyTestResult   (sends a labelled test message to the saved notification webhook;
 *                                                 400 when none is saved; delivery problems answer 200 with ok: false)
 *   GET    /api/providers                      → ProviderStatus[]
 *   PUT    /api/providers/:id/key SetKeyBody   → ProviderStatus     (validates the key by listing models)
 *   DELETE /api/providers/:id/key              → ProviderStatus
 *   GET    /api/providers/:id/models?source=   → ModelInfo[]        (source "replit": the models offered through Replit AI Integrations;
 *                                                 default: the models of the owner's own key)
 *   GET    /api/usage?days=                    → UsageSummary       (AI calls, tokens and cost per provider, model, role and billing
 *                                                 source; days 1-365, default 30)
 *   GET    /api/ai                             → AiStatus           (which source pays for the AI: own keys or Replit credits; choose it
 *                                                 with PATCH /api/settings { aiSource })
 *
 *  Agent control
 *   POST   /api/agent/enable                   → AgentStatus        (owner switch on; starts working)
 *   POST   /api/agent/disable                  → AgentStatus        (owner switch off; current run stops at the next step)
 *   POST   /api/agent/stop-run                 → AgentStatus        (abort only the current run)
 *   POST   /api/agent/wake                     → AgentStatus        (start now: skip the idle sleep and retry delays)
 *
 *  Campaigns & files
 *   GET    /api/campaigns                      → Campaign[]
 *   POST   /api/campaigns         CampaignInput → Campaign          (status "active" starts onboarding on the next cycle)
 *   GET    /api/campaigns/:id                  → Campaign
 *   PATCH  /api/campaigns/:id     Partial<CampaignInput> & { status?, strategy?, brief? } → Campaign
 *   DELETE /api/campaigns/:id                  → { ok: true }
 *   POST   /api/campaigns/:id/reonboard        → Campaign           (re-read the website/files and rebuild the brief)
 *   GET    /api/campaigns/:id/files            → FileMeta[]
 *   POST   /api/campaigns/:id/files            multipart/form-data, field "files" (1..10) → FileMeta[]
 *   DELETE /api/files/:id                      → { ok: true }
 *   GET    /api/files/:id/download             → the file bytes (auth required)
 *
 *  Tasks & runs
 *   GET    /api/tasks?campaignId=&status=a,b&limit=   → Task[]
 *   POST   /api/tasks             TaskInput    → Task
 *   PATCH  /api/tasks/:id         Partial<TaskInput> & { status? } → Task
 *   DELETE /api/tasks/:id                      → { ok: true }
 *   GET    /api/runs?campaignId=&taskId=&limit=      → Run[]
 *   GET    /api/runs/:id                       → RunDetail
 *
 *  Activity
 *   GET    /api/events?afterId=&beforeId=&campaignId=&limit=  → AgentEvent[]   (newest first)
 *   GET    /api/events/stream                  → text/event-stream; each message `data: <AgentEvent JSON>`
 *                                                 (persisted and ephemeral events; a comment ping every 20s)
 *
 *  Memory ("Brain")
 *   GET    /api/memories?campaignId=&kind=&q=&status=&limit=  → Memory[]
 *   POST   /api/memories          MemoryInput  → Memory
 *   PATCH  /api/memories/:id      Partial<MemoryInput> & { status? } → Memory
 *   DELETE /api/memories/:id                   → { ok: true }
 *   POST   /api/learn             LearnBody    → Task               (queue a learning task: study a URL/video/topic)
 *
 *  Human in the loop
 *   GET    /api/help?status=open|all&campaignId=     → HelpRequest[]
 *   POST   /api/help/:id/resolve  { response: string } → HelpRequest   (unblocks the task)
 *   POST   /api/help/:id/dismiss               → HelpRequest
 *   GET    /api/messages?campaignId=&limit=    → ChatMessage[]      (oldest first)
 *   POST   /api/messages          { campaignId: string | null, content: string } → ChatMessage
 *                                                 (the agent's reply arrives later as a "message" event)
 *
 *  Selling
 *   GET    /api/metrics?campaignId=&days=      → MetricsSummary
 *   GET    /api/leads?campaignId=&status=&limit=     → Lead[]
 *   PATCH  /api/leads/:id         LeadPatch    → Lead
 *   DELETE /api/leads/:id                      → { ok: true }
 *   GET    /api/leads/export.csv?campaignId=   → text/csv
 *   POST   /api/conversions       ConversionInput → Conversion      (owner records a sale manually)
 *   GET    /api/pages?campaignId=              → LandingPage[]
 *   GET    /api/pages/:id                      → LandingPageDetail
 *   PATCH  /api/pages/:id         { title?, html?, status? } → LandingPageDetail
 *   POST   /api/pages/:id/preview              → PagePreview        (a signed address that shows the page, drafts too, for ~10 minutes)
 *   DELETE /api/pages/:id                      → { ok: true }
 *   GET    /api/links?campaignId=              → TrackedLink[]
 *   POST   /api/links             LinkInput    → TrackedLink        (same rules as the agent's create_tracked_link)
 *   DELETE /api/links/:id                      → { ok: true }
 *
 *  Accounts vault
 *   GET    /api/accounts                       → AccountEntry[]
 *   POST   /api/accounts          AccountInput → AccountEntry
 *   PATCH  /api/accounts/:id      Partial<AccountInput> → AccountEntry
 *   DELETE /api/accounts/:id                   → { ok: true }
 *   POST   /api/accounts/:id/reveal            → { username: string, password: string }
 *
 *  Browser
 *   GET    /api/browser                        → BrowserStatus
 *   POST   /api/browser/restart                → BrowserStatus
 *   POST   /api/browser/control   { control: 'human' | 'agent' } → BrowserStatus
 *   POST   /api/browser/clear                  → BrowserStatus      (wipe cookies/logins; asks nothing)
 *   WS     /ws/live                            → see "Live view protocol" below
 *
 *  Public (no auth)
 *   GET    /healthz                            → { ok: true }
 *   GET    /p/:slug                            → the published landing page (sandboxed by CSP)
 *   GET    /p/:slug?preview=<token>            → with a valid token from POST /api/pages/:id/preview: the page even when it is a draft,
 *                                                 no visit counted, X-Robots-Tag: noindex, Cache-Control: no-store; its lead form
 *                                                 shows the thank-you view without creating a lead. Invalid tokens are ignored.
 *   POST   /p/:slug/lead                       form-urlencoded or JSON lead form → 303 back to /p/:slug?thanks=1 (or JSON)
 *   GET    /r/:code                            → 302 to the target with UTM parameters; counts a click
 *   GET    /f/:id/:name                        → a public asset
 *   POST   /hook/conversion/:campaignId?key=   → { ok: true }   (record a sale from Stripe/Zapier/etc.; key = campaign webhook key)
 *   GET    /t/c.gif?c=<campaignId>&v=<amount>  → 1x1 gif; counts a conversion (thank-you page pixel)
 *
 * Live view protocol (/ws/live, same-origin, cookie-authenticated)
 *   server → client, binary : one JPEG frame of the active tab.
 *   server → client, text   : LiveServerMessage (JSON)
 *   client → server, text   : LiveClientMessage (JSON)
 *   Coordinates are CSS pixels of the browser viewport (see BrowserStatus.viewport); the client maps from its canvas.
 *   Input messages are ignored unless control === 'human'.
 */

import type {
  AccountEntry,
  AgentEvent,
  AiSource,
  AppSettings,
  BrowserStatus,
  BusinessIdentity,
  LeadStatus,
  MemoryKind,
  ModelChoice,
  ModelRole,
  ProviderId,
  Run,
  RunStep,
  Task,
  TaskKind,
} from './types';

export interface ApiError {
  error: string;
  /** Machine-readable code, e.g. "unauthorized", "invalid", "not_found", "rate_limited", "conflict". */
  code: string;
}

export const CSRF_HEADER = 'X-Requested-With';
export const CSRF_VALUE = 'rainmaker';

// ── auth
export interface SetupBody {
  /** One-time code from the server log; not needed when ADMIN_PASSWORD is set as a secret. */
  setupCode?: string;
  password: string;
}
export interface LoginBody {
  password: string;
}
export interface ChangePasswordBody {
  currentPassword: string;
  newPassword: string;
}

// ── settings / providers
/**
 * PATCH /api/settings body: any subset of AppSettings, merged into the stored settings (nested objects too).
 * `models.<role>: null` removes the pin for that role, so the job goes back to the automatic choice (the same for
 * `replitModels`, the pins used while the AI runs through Replit). `aiSource: null` goes back to the automatic source.
 * `notifyWebhookUrl` and `browser.cdpUrl` accept '' or null to clear them.
 */
export type SettingsPatch = Partial<Omit<AppSettings, 'models' | 'replitModels' | 'business' | 'learning' | 'review' | 'browser'>> & {
  models?: Partial<Record<ModelRole, ModelChoice | null>>;
  replitModels?: Partial<Record<ModelRole, ModelChoice | null>>;
  business?: Partial<BusinessIdentity>;
  learning?: Partial<AppSettings['learning']>;
  review?: Partial<AppSettings['review']>;
  browser?: Partial<AppSettings['browser']>;
};

export interface SetKeyBody {
  apiKey: string;
}

/** Outcome of POST /api/settings/notify-test. `message` is a plain sentence for the owner. */
export interface NotifyTestResult {
  ok: boolean;
  message: string;
  /** HTTP status the webhook answered, when it answered at all. */
  status: number | null;
}

/** One provider/model/role line of GET /api/usage. */
export interface UsageRow {
  provider: ProviderId;
  model: string;
  /** The job the calls were made for; '' for calls recorded without a role. */
  role: ModelRole | '';
  calls: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Who billed the calls: the owner's own key ('keys') or Replit credits ('replit'). Missing = 'keys'. */
  billing?: AiSource;
}

export interface UsageSummary {
  days: number;
  /** Start of the period (UTC midnight, ISO); the period ends now. */
  since: string;
  /** Most expensive first. */
  rows: UsageRow[];
  totals: { calls: number; inputTokens: number; cachedTokens: number; outputTokens: number; costUsd: number };
  /** Cost (USD) of the period per billing source. */
  bySource?: Record<AiSource, number>;
}

// ── campaigns
export interface CampaignInput {
  name: string;
  sourceUrl?: string | null;
  goal?: string;
  ctaUrl?: string | null;
  notes?: string;
  status?: 'draft' | 'active' | 'paused' | 'archived';
}

// ── tasks
export interface TaskInput {
  campaignId: string;
  title: string;
  description?: string;
  kind?: TaskKind;
  priority?: number;
  notBefore?: string | null;
}

export interface RunDetail {
  run: Run;
  task: Task | null;
  steps: RunStep[];
}

// ── memory
export interface MemoryInput {
  campaignId?: string | null;
  kind: MemoryKind;
  title: string;
  content: string;
  tags?: string[];
  source?: string | null;
  importance?: number;
}

export interface LearnBody {
  campaignId: string;
  /** A URL (article, YouTube video) and/or a topic/question to study. */
  url?: string;
  topic?: string;
}

// ── selling
export interface LeadPatch {
  status?: LeadStatus;
  notes?: string;
  value?: number | null;
  name?: string;
  email?: string;
  phone?: string;
}

/** A short preview address for the owner: /p/<slug>?preview=<token>, valid until `expiresAt`, for this page only. */
export interface PagePreview {
  url: string;
  expiresAt: string;
}

/** POST /api/links. `targetUrl` is any public http(s) address or one of the app's own /p/<slug> pages. */
export interface LinkInput {
  campaignId: string;
  targetUrl: string;
  label?: string;
  /** "facebook", "newsletter"...; normalised to lower case, "other" when empty. */
  channel?: string;
}

export interface ConversionInput {
  campaignId: string;
  leadId?: string | null;
  amount?: number | null;
  currency?: string;
  note?: string;
}

export interface AccountInput {
  campaignId?: string | null;
  site: string;
  label?: string;
  username: string;
  /** Omit or send '' to keep the stored password unchanged (no password on create); null clears the stored one. */
  password?: string | null;
  loginUrl?: string | null;
  notes?: string;
  status?: AccountEntry['status'];
}

// ── live view
export type LiveServerMessage =
  | { type: 'status'; status: BrowserStatus }
  | { type: 'event'; event: AgentEvent }
  | { type: 'error'; message: string };

export type MouseButton = 'left' | 'middle' | 'right';

export type LiveClientMessage =
  | { type: 'control'; control: 'human' | 'agent' }
  | { type: 'mouse'; action: 'move' | 'down' | 'up' | 'click' | 'dblclick'; x: number; y: number; button?: MouseButton; modifiers?: number }
  | { type: 'wheel'; x: number; y: number; deltaX: number; deltaY: number }
  /** A physical key. `key` is a DOM KeyboardEvent.key ("a", "Enter", "ArrowLeft"...), `code` a KeyboardEvent.code. */
  | { type: 'key'; action: 'down' | 'up' | 'press'; key: string; code?: string; modifiers?: number }
  /** Committed text (mobile soft keyboards, IME, paste). */
  | { type: 'text'; text: string }
  | { type: 'nav'; action: 'goto' | 'back' | 'forward' | 'reload'; url?: string }
  | { type: 'tab'; action: 'switch' | 'close' | 'new'; id?: string; url?: string }
  /** Ask for an immediate fresh frame (after connecting or resizing). */
  | { type: 'refresh' }
  /** Viewer hint; the server may lower quality/fps for slow links. quality 20-90. */
  | { type: 'quality'; quality: number };

/** Bit flags for `modifiers` (same as CDP): Alt=1, Ctrl=2, Meta=4, Shift=8. */
export const MODIFIER = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 } as const;
