/**
 * Types shared by the server and the dashboard (web/).
 * Everything here is plain JSON: dates are ISO-8601 strings, ids are short strings such as "tsk_x7k2p9q4ab".
 */

// ───────────────────────────────────────────────────────────── providers / models

export type ProviderId = 'anthropic' | 'openai' | 'google';
export const PROVIDER_IDS: ProviderId[] = ['anthropic', 'openai', 'google'];

/** What a model is used for. `agent` drives the browser/tool loop, `fast` does cheap helper calls. */
export type ModelRole = 'agent' | 'fast' | 'research' | 'image';
export const MODEL_ROLES: ModelRole[] = ['agent', 'fast', 'research', 'image'];

export interface ModelChoice {
  provider: ProviderId;
  model: string;
}

/**
 * Who pays for the agent's AI. `keys`: the owner's own provider API keys (each vendor bills the owner).
 * `replit`: Replit AI Integrations, Replit-managed access to the same vendors, billed to the owner's Replit credits
 * at the vendors' public prices. Only available when the app runs on Replit with the integration approved.
 */
export type AiSource = 'keys' | 'replit';
export const AI_SOURCES: AiSource[] = ['keys', 'replit'];

/** Optional things beyond chat and tool calls; each needs a provider (and source) that offers it. */
export type AiCapability = 'search' | 'image' | 'video' | 'deepResearch';
export const AI_CAPABILITIES: AiCapability[] = ['search', 'image', 'video', 'deepResearch'];

/** One provider through Replit AI Integrations. */
export interface ReplitProviderStatus {
  /** The integration's address and access token for this provider are present in the environment. */
  available: boolean;
  /** Default model per role when the AI runs through Replit (Replit offers a narrower, older catalogue). */
  defaults: Partial<Record<ModelRole, string>>;
  /** Place of this provider in the automatic choice per role in Replit mode, 0 = tried first. */
  preference: Partial<Record<ModelRole, number>>;
  /** Optional capabilities this provider offers through Replit. */
  capabilities: AiCapability[];
  lastError: string | null;
}

/** Which source the AI runs through, and what that means for the owner (GET /api/ai, AppState.ai). */
export interface AiStatus {
  /** The owner's choice; null = automatic (own keys when any key exists, else Replit AI when it is available). */
  chosen: AiSource | null;
  /** The source the agent's jobs run through now; null when neither has anything configured. */
  active: AiSource | null;
  replit: {
    /** At least one provider is reachable through Replit AI Integrations. */
    available: boolean;
    providers: ProviderId[];
    /** The app runs on Replit (so the integration can be turned on). */
    onReplit: boolean;
  };
  /** Providers with an own key (saved in the dashboard or set as a server secret). */
  keys: { providers: ProviderId[] };
  /** Capabilities the active source cannot serve that run through the other source instead. */
  borrowed: Partial<Record<AiCapability, AiSource>>;
  /** Capabilities no source can serve now. */
  unavailable: AiCapability[];
  /** Plain sentences for the owner about the above. */
  notes: string[];
}

export interface ModelInfo {
  id: string;
  label: string;
  provider: ProviderId;
  /** Coarse capability hints used to filter dropdowns; best effort. */
  vision?: boolean;
  tools?: boolean;
  image?: boolean;
  contextWindow?: number | null;
}

export interface ProviderStatus {
  id: ProviderId;
  label: string;
  /** true when a key is stored in the app or supplied through an environment secret. */
  configured: boolean;
  source: 'app' | 'env' | null;
  /** Last four characters of the key, for display. */
  keyHint: string | null;
  lastError: string | null;
  /** Defaults the app would pick for each role with this provider. */
  defaults: Partial<Record<ModelRole, string>>;
  /**
   * Place of this provider in the automatic choice for each role, 0 = tried first. For a role without a pin, the job
   * runs on the configured provider with the lowest number that has a default for it. Missing role = never automatic.
   */
  preference: Partial<Record<ModelRole, number>>;
  /** This provider through Replit AI Integrations (the own-key fields above are unaffected by it). */
  replit?: ReplitProviderStatus;
  /** The source this provider's calls are billed through now; null when the active source does not use it. */
  activeSource?: AiSource | null;
}

// ───────────────────────────────────────────────────────────── settings

/**
 * full       – acts on its own. Still stops for sign-ins/2FA/CAPTCHAs and for payments above the spend allowance.
 * balanced   – additionally asks before creating a new account, before the first post on a new channel
 *              and before messaging individual people directly.
 * supervised – asks before every externally visible action (publish, post, send, sign up).
 */
export type AutonomyMode = 'full' | 'balanced' | 'supervised';

export interface BusinessIdentity {
  ownerName: string;
  businessName: string;
  /** Contact e-mail the agent may use when signing up for services on the owner's behalf. */
  email: string;
  phone: string;
  website: string;
  address: string;
  /** Free-form facts: legal entity, social handles, things the agent must know or must not say. */
  notes: string;
}

export interface AppSettings {
  autonomy: AutonomyMode;
  /** Hard cap on model spend per UTC day, in USD. The agent sleeps until the next day once it is reached. */
  dailyBudgetUsd: number;
  /** Money the agent may spend on purchases/ads without asking, in USD (0 = always ask). */
  spendAllowanceUsd: number;
  maxStepsPerTask: number;
  /** Pause between two runs, seconds. */
  idleSeconds: number;
  effort: 'low' | 'medium' | 'high';
  /** Explicit model per role. A missing role means "auto": the best default of the first configured provider. */
  models: Partial<Record<ModelRole, ModelChoice>>;
  /** Who pays for the AI; null = automatic (own keys when any key exists, else Replit AI when it is available). */
  aiSource: AiSource | null;
  /** Pinned models used while the AI runs through Replit; `models` pins are never sent to Replit. */
  replitModels: Partial<Record<ModelRole, ModelChoice>>;
  business: BusinessIdentity;
  /** Hostnames (suffix match) the agent must never open. */
  blockedDomains: string[];
  learning: { enabled: boolean; everyHours: number };
  review: { everyHours: number };
  /** Optional webhook (POST JSON) for "needs you" notifications and new leads. */
  notifyWebhookUrl: string | null;
  browser: {
    width: number;
    height: number;
    /** Optional remote browser (any CDP websocket endpoint). Empty = local Chromium on this machine. */
    cdpUrl: string | null;
  };
}

// ───────────────────────────────────────────────────────────── campaigns (a product/service to sell)

export type CampaignStatus = 'draft' | 'active' | 'paused' | 'archived';

export interface ProductBrief {
  name: string;
  oneLiner: string;
  description: string;
  category: string;
  audience: string[];
  painPoints: string[];
  benefits: string[];
  features: string[];
  pricing: string;
  offer: string;
  proof: string[];
  objections: { objection: string; answer: string }[];
  differentiators: string[];
  tone: string;
  keywords: string[];
  /** Things the agent must not claim or do for this product. */
  constraints: string[];
  /** Facts the agent could not find and would like the owner to supply. */
  unknowns: string[];
}

export interface Campaign {
  id: string;
  name: string;
  status: CampaignStatus;
  /** Website describing the product, if any. */
  sourceUrl: string | null;
  /** What "a sale" means here, in the owner's words, e.g. "book a demo call" or "buy the $49 course". */
  goal: string;
  /** Where buyers should end up (checkout / booking / contact link). */
  ctaUrl: string | null;
  /** Free-form owner instructions for this campaign. */
  notes: string;
  brief: ProductBrief | null;
  /** The agent's current go-to-market strategy, markdown. Rewritten by the agent during reviews. */
  strategy: string;
  /** Secret for the public conversion webhook /hook/conversion/<id>?key=<webhookKey>. */
  webhookKey: string;
  onboardedAt: string | null;
  lastReviewAt: string | null;
  lastLearnAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type FileKind = 'upload' | 'asset' | 'download';

export interface FileMeta {
  id: string;
  campaignId: string | null;
  name: string;
  mime: string;
  size: number;
  kind: FileKind;
  /** true when the file is reachable without login at /f/<id>/<name> (generated marketing assets). */
  isPublic: boolean;
  /** Whether text could be extracted (documents). */
  hasText: boolean;
  createdAt: string;
}

// ───────────────────────────────────────────────────────────── tasks / runs

export type TaskStatus = 'todo' | 'in_progress' | 'blocked' | 'done' | 'failed' | 'cancelled';
export type TaskKind =
  | 'setup'
  | 'research'
  | 'content'
  | 'publish'
  | 'outreach'
  | 'engage'
  | 'analysis'
  | 'learning'
  | 'maintenance'
  | 'other';
export const TASK_KINDS: TaskKind[] = [
  'setup', 'research', 'content', 'publish', 'outreach', 'engage', 'analysis', 'learning', 'maintenance', 'other',
];

export interface Task {
  id: string;
  campaignId: string;
  title: string;
  description: string;
  kind: TaskKind;
  status: TaskStatus;
  /** 0-100, higher runs sooner. */
  priority: number;
  createdBy: 'agent' | 'owner' | 'system';
  result: string | null;
  blockedReason: string | null;
  /** Open help request that blocks this task, if any. */
  helpRequestId: string | null;
  /** Do not start before this time (scheduled follow-ups). */
  notBefore: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export type RunKind = 'onboard' | 'task' | 'learn' | 'review' | 'chat';
export type RunStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'blocked' | 'interrupted';

export interface Run {
  id: string;
  campaignId: string | null;
  taskId: string | null;
  kind: RunKind;
  status: RunStatus;
  title: string;
  provider: ProviderId | null;
  model: string | null;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  summary: string | null;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface StepAction {
  tool: string;
  /** Arguments as sent by the model, with secrets removed and long strings truncated. */
  args: Record<string, unknown>;
  ok: boolean;
  /** Short outcome, truncated. */
  result: string;
}

export interface RunStep {
  id: string;
  runId: string;
  index: number;
  /** The agent's own one-line reasoning for this step. */
  note: string;
  actions: StepAction[];
  url: string | null;
  costUsd: number;
  createdAt: string;
}

// ───────────────────────────────────────────────────────────── memory (how the agent improves itself)

/**
 * playbook – selling/marketing principles distilled from sources (books, videos, articles, deep research).
 * lesson   – what the agent learned from its own results ("X got no replies, Y did").
 * skill    – a reusable how-to for a website or workflow ("Posting to a Facebook Page").
 * fact     – durable facts about the business, product, accounts and the owner's preferences.
 * research – longer research reports.
 * note     – anything else worth keeping.
 */
export type MemoryKind = 'playbook' | 'lesson' | 'skill' | 'fact' | 'research' | 'note';
export const MEMORY_KINDS: MemoryKind[] = ['playbook', 'lesson', 'skill', 'fact', 'research', 'note'];

export interface Memory {
  id: string;
  /** null = applies to every campaign. */
  campaignId: string | null;
  kind: MemoryKind;
  title: string;
  content: string;
  tags: string[];
  /** Where it came from (URL, book title, "own experience"...). */
  source: string | null;
  /** 1 (minor) - 5 (core principle). */
  importance: number;
  uses: number;
  status: 'active' | 'archived';
  createdBy: 'agent' | 'owner' | 'seed';
  createdAt: string;
  updatedAt: string;
}

// ───────────────────────────────────────────────────────────── human in the loop

export type HelpKind = 'login' | 'captcha' | 'verification' | 'approval' | 'question' | 'payment' | 'other';

export interface HelpRequest {
  id: string;
  campaignId: string | null;
  runId: string | null;
  taskId: string | null;
  kind: HelpKind;
  title: string;
  detail: string;
  /** Page the human should look at in the live browser, if relevant. */
  url: string | null;
  /** Quick-reply choices, e.g. ["Approve", "Reject"]. Empty = free text. */
  options: string[];
  status: 'open' | 'resolved' | 'dismissed';
  response: string | null;
  createdAt: string;
  resolvedAt: string | null;
  /** For approvals and spend requests: exactly what "Approve" allows (one kind of action on one site). */
  action?: HelpAction | null;
}

/**
 * The structured part of an approval: the owner's "Approve" grants this and nothing else, for one use (or `times`),
 * on this site only, and it expires.
 */
export interface HelpAction {
  /** post = publish, reply, comment, send, invite…; more_posts = lift today's posting limit on the site. */
  kind: 'signup' | 'post' | 'purchase' | 'publish_page' | 'public_file' | 'more_posts';
  /** Host name ("reddit.com"); for publish_page the page slug, for public_file the file name. */
  site: string;
  /** One line for the owner, shown as "Approve: <summary>", e.g. "post on reddit.com". */
  summary: string;
  /** How many such actions the approval covers (default 1). */
  times?: number;
  /** purchase: the most the purchase may cost, in `currency`. */
  amount?: number;
  currency?: string;
}

export interface ChatMessage {
  id: string;
  campaignId: string | null;
  role: 'owner' | 'agent';
  content: string;
  createdAt: string;
}

// ───────────────────────────────────────────────────────────── selling: pages, links, leads, conversions

export interface LandingPage {
  id: string;
  campaignId: string;
  slug: string;
  title: string;
  status: 'draft' | 'published' | 'archived';
  views: number;
  submissions: number;
  /** Public URL (absolute). */
  url: string;
  createdAt: string;
  updatedAt: string;
}

export interface LandingPageDetail extends LandingPage {
  html: string;
}

export interface TrackedLink {
  id: string;
  campaignId: string;
  code: string;
  targetUrl: string;
  label: string;
  /** Where the link is used: "facebook", "reddit", "email", "landing-page"... */
  channel: string;
  clicks: number;
  /** Public short URL (absolute). */
  url: string;
  createdAt: string;
}

export type LeadStatus = 'new' | 'contacted' | 'qualified' | 'won' | 'lost';

export interface Lead {
  id: string;
  campaignId: string;
  name: string;
  email: string;
  phone: string;
  message: string;
  /** Page slug, link code or channel that produced the lead. */
  source: string;
  status: LeadStatus;
  /** Deal value in the account currency, if known. */
  value: number | null;
  notes: string;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface Conversion {
  id: string;
  campaignId: string;
  leadId: string | null;
  amount: number | null;
  currency: string;
  source: string;
  note: string;
  createdAt: string;
}

export interface AccountEntry {
  id: string;
  campaignId: string | null;
  /** Hostname, e.g. "facebook.com". */
  site: string;
  label: string;
  username: string;
  hasPassword: boolean;
  loginUrl: string | null;
  status: 'active' | 'needs_login' | 'needs_verification' | 'blocked';
  notes: string;
  createdBy: 'agent' | 'owner';
  createdAt: string;
  updatedAt: string;
}

export interface MetricsPoint {
  /** YYYY-MM-DD (UTC). */
  day: string;
  views: number;
  clicks: number;
  leads: number;
  conversions: number;
  revenue: number;
  costUsd: number;
}

export interface MetricsSummary {
  days: number;
  totals: { views: number; clicks: number; leads: number; conversions: number; revenue: number; costUsd: number };
  /** Totals of the preceding period of the same length, for deltas. */
  previous: { views: number; clicks: number; leads: number; conversions: number; revenue: number; costUsd: number };
  series: MetricsPoint[];
  byChannel: { channel: string; clicks: number; leads: number }[];
  topLinks: { code: string; label: string; channel: string; clicks: number }[];
  topPages: { slug: string; title: string; views: number; submissions: number }[];
  /**
   * Sales per currency (codes as recorded, upper case), largest revenue first. `totals.revenue` and the series add
   * amounts of every currency as they are; use this to show money in the right currency. Sales without an amount
   * count in `conversions` only.
   */
  revenueByCurrency: { currency: string; revenue: number; conversions: number; previousRevenue: number }[];
}

// ───────────────────────────────────────────────────────────── live state

export type AgentPhase =
  | 'stopped'          // the owner switched the agent off
  | 'starting'
  | 'idle'             // nothing runnable right now, sleeping until nextWakeAt
  | 'working'          // a run is in progress
  | 'waiting_human'    // every runnable task is blocked on the owner, or the owner holds the browser
  | 'budget_exhausted' // daily budget reached
  | 'no_provider'      // no usable API key
  | 'no_campaign'      // nothing to sell yet
  | 'error';

export interface AgentStatus {
  phase: AgentPhase;
  /** Human readable one-liner: what it is doing / why it is waiting. */
  detail: string;
  /** The owner's on/off switch. */
  enabled: boolean;
  currentRun: Run | null;
  currentTask: Task | null;
  control: BrowserControl;
  spentTodayUsd: number;
  dailyBudgetUsd: number;
  nextWakeAt: string | null;
  lastError: string | null;
  openHelp: number;
}

export type BrowserControl = 'agent' | 'human';

export interface TabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserStatus {
  running: boolean;
  mode: 'local' | 'remote';
  control: BrowserControl;
  url: string | null;
  title: string | null;
  tabs: TabInfo[];
  viewport: { width: number; height: number };
  viewers: number;
  lastError: string | null;
  /** When the login state (cookies etc.) was last backed up to the database. */
  stateSavedAt: string | null;
}

export type EventLevel = 'info' | 'success' | 'warn' | 'error';

/**
 * Activity feed entry. Persisted events have a numeric id; ephemeral ones (cursor moves, status ticks) have id 0.
 *
 * Types in use:
 *  agent.status   data: AgentStatus                      (ephemeral)
 *  run.started    data: { run }
 *  run.finished   data: { run }
 *  step           data: { runId, index, note, actions: StepAction[], url }
 *  action         data: { tool, label, x?, y? }          (ephemeral; drives the cursor overlay on the live view)
 *  task.updated   data: { task }
 *  help.created   data: { help }      help.resolved  data: { help }
 *  message        data: { message }
 *  lead.created   data: { lead }
 *  conversion     data: { conversion }
 *  memory.saved   data: { memory: {id, kind, title} }
 *  page.saved     data: { page }
 *  browser        data: BrowserStatus                    (ephemeral)
 *  log            data: {}
 */
export interface AgentEvent {
  id: number;
  ts: string;
  type: string;
  level: EventLevel;
  campaignId: string | null;
  runId: string | null;
  title: string;
  data: Record<string, unknown>;
}

/** Everything the dashboard needs for first paint. */
export interface AppState {
  appName: string;
  version: string;
  publicBaseUrl: string;
  agent: AgentStatus;
  browser: BrowserStatus;
  providers: ProviderStatus[];
  /** Which source pays for the AI (own keys or Replit credits). */
  ai?: AiStatus;
  campaigns: Campaign[];
  storage: {
    kind: 'postgres' | 'pglite';
    /** false = data lives on an ephemeral disk and will be lost on redeploy; the UI shows a warning. */
    durable: boolean;
  };
  /** Non-fatal configuration problems worth showing ("no Chromium found", "APP_SECRET not set"...). */
  warnings: string[];
}

export interface AuthState {
  /** false until an admin password exists. */
  configured: boolean;
  authenticated: boolean;
  /** true when first-run setup needs the one-time code printed in the server log. */
  setupCodeRequired: boolean;
  appName: string;
}
