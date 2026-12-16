import type {
  AccountEntry,
  AgentEvent,
  Campaign,
  CampaignStatus,
  ChatMessage,
  Conversion,
  EventLevel,
  FileKind,
  FileMeta,
  HelpAction,
  HelpKind,
  HelpRequest,
  LandingPage,
  LandingPageDetail,
  Lead,
  LeadStatus,
  Memory,
  MemoryKind,
  MetricsPoint,
  MetricsSummary,
  ModelRole,
  ProductBrief,
  ProviderId,
  AiSource,
  Run,
  RunKind,
  RunStatus,
  RunStep,
  StepAction,
  Task,
  TaskKind,
  TaskStatus,
  TrackedLink,
} from '../../shared/types';
import { MODEL_ROLES } from '../../shared/types';
import type { UsageRow } from '../../shared/api';
import type { CryptoBox } from '../crypto/box';
import { DecryptError } from '../crypto/box';
import { createLogger } from '../util/log';
import { dayKey, newId, randomToken } from '../util/misc';
import type { Db } from './index';

const log = createLogger('repos');

/**
 * Typed data access. Every method is a single statement (no cross-call transactions), so repositories are safe to
 * use from concurrent async code. DTOs returned here are exactly the shapes in shared/types.ts.
 */

type Row = Record<string, any>;

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));

/** "$3,$4,$5" for an IN (...) list starting at parameter index `start`. */
function placeholders(count: number, start: number): string {
  return Array.from({ length: count }, (_, i) => `$${start + i}`).join(',');
}

/** Build "SET a = $1, b = $2" from a patch, skipping undefined. Returns null when nothing to set. */
function buildSet(
  patch: Record<string, unknown>,
  columns: Record<string, string>,
  jsonColumns: string[] = [],
): { sql: string; params: unknown[] } | null {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [key, column] of Object.entries(columns)) {
    const value = patch[key];
    if (value === undefined) continue;
    if (jsonColumns.includes(column)) {
      params.push(value === null ? null : JSON.stringify(value));
      sets.push(`${column} = $${params.length}::jsonb`);
    } else {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    }
  }
  if (sets.length === 0) return null;
  return { sql: sets.join(', '), params };
}

// ───────────────────────────────────────────────────────────── mappers

const toCampaign = (r: Row): Campaign => ({
  id: r.id,
  name: r.name,
  status: r.status,
  sourceUrl: r.source_url,
  goal: r.goal,
  ctaUrl: r.cta_url,
  notes: r.notes,
  brief: r.brief ?? null,
  strategy: r.strategy,
  webhookKey: r.webhook_key,
  onboardedAt: isoOrNull(r.onboarded_at),
  lastReviewAt: isoOrNull(r.last_review_at),
  lastLearnAt: isoOrNull(r.last_learn_at),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const toFileMeta = (r: Row): FileMeta => ({
  id: r.id,
  campaignId: r.campaign_id,
  name: r.name,
  mime: r.mime,
  size: r.size,
  kind: r.kind,
  isPublic: r.is_public,
  hasText: Boolean(r.has_text),
  createdAt: iso(r.created_at),
});

const toTask = (r: Row): Task => ({
  id: r.id,
  campaignId: r.campaign_id,
  title: r.title,
  description: r.description,
  kind: r.kind,
  status: r.status,
  priority: r.priority,
  createdBy: r.created_by,
  result: r.result,
  blockedReason: r.blocked_reason,
  helpRequestId: r.help_request_id,
  notBefore: isoOrNull(r.not_before),
  attempts: r.attempts,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
  startedAt: isoOrNull(r.started_at),
  finishedAt: isoOrNull(r.finished_at),
});

const toRun = (r: Row): Run => ({
  id: r.id,
  campaignId: r.campaign_id,
  taskId: r.task_id,
  kind: r.kind,
  status: r.status,
  title: r.title,
  provider: r.provider,
  model: r.model,
  steps: r.steps,
  inputTokens: r.input_tokens,
  outputTokens: r.output_tokens,
  costUsd: r.cost_usd,
  summary: r.summary,
  error: r.error,
  startedAt: iso(r.started_at),
  endedAt: isoOrNull(r.ended_at),
});

const toStep = (r: Row): RunStep => ({
  id: r.id,
  runId: r.run_id,
  index: r.idx,
  note: r.note,
  actions: r.actions ?? [],
  url: r.url,
  costUsd: r.cost_usd,
  createdAt: iso(r.created_at),
});

const toEvent = (r: Row): AgentEvent => ({
  id: r.id,
  ts: iso(r.ts),
  type: r.type,
  level: r.level,
  campaignId: r.campaign_id,
  runId: r.run_id,
  title: r.title,
  data: r.data ?? {},
});

const toMemory = (r: Row): Memory => ({
  id: r.id,
  campaignId: r.campaign_id,
  kind: r.kind,
  title: r.title,
  content: r.content,
  tags: r.tags ?? [],
  source: r.source,
  importance: r.importance,
  uses: r.uses,
  status: r.status,
  createdBy: r.created_by,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const toHelp = (r: Row): HelpRequest => ({
  id: r.id,
  campaignId: r.campaign_id,
  runId: r.run_id,
  taskId: r.task_id,
  kind: r.kind,
  title: r.title,
  detail: r.detail,
  url: r.url,
  options: r.options ?? [],
  status: r.status,
  response: r.response,
  createdAt: iso(r.created_at),
  resolvedAt: isoOrNull(r.resolved_at),
  ...(r.action ? { action: r.action } : {}),
});

const toMessage = (r: Row): ChatMessage => ({
  id: r.id,
  campaignId: r.campaign_id,
  role: r.role,
  content: r.content,
  createdAt: iso(r.created_at),
});

const toLead = (r: Row): Lead => ({
  id: r.id,
  campaignId: r.campaign_id,
  name: r.name,
  email: r.email,
  phone: r.phone,
  message: r.message,
  source: r.source,
  status: r.status,
  value: r.value,
  notes: r.notes,
  data: r.data ?? {},
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

const toConversion = (r: Row): Conversion => ({
  id: r.id,
  campaignId: r.campaign_id,
  leadId: r.lead_id,
  amount: r.amount,
  currency: r.currency,
  source: r.source,
  note: r.note,
  createdAt: iso(r.created_at),
});

const toAccount = (r: Row): AccountEntry => ({
  id: r.id,
  campaignId: r.campaign_id,
  site: r.site,
  label: r.label,
  username: r.username,
  hasPassword: Boolean(r.secret),
  loginUrl: r.login_url,
  status: r.status,
  notes: r.notes,
  createdBy: r.created_by,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

// ───────────────────────────────────────────────────────────── inputs

export interface NewCampaign {
  name: string;
  status?: CampaignStatus;
  sourceUrl?: string | null;
  goal?: string;
  ctaUrl?: string | null;
  notes?: string;
}
export interface CampaignPatch {
  name?: string;
  status?: CampaignStatus;
  sourceUrl?: string | null;
  goal?: string;
  ctaUrl?: string | null;
  notes?: string;
  brief?: ProductBrief | null;
  strategy?: string;
  onboardedAt?: Date | null;
  lastReviewAt?: Date | null;
  lastLearnAt?: Date | null;
}
export interface NewFile {
  campaignId: string | null;
  name: string;
  mime: string;
  kind?: FileKind;
  isPublic?: boolean;
  data: Buffer;
  textExtract?: string | null;
  meta?: Record<string, unknown>;
}
export interface NewTask {
  campaignId: string;
  title: string;
  description?: string;
  kind?: TaskKind;
  status?: TaskStatus;
  priority?: number;
  createdBy?: Task['createdBy'];
  notBefore?: Date | string | null;
}
export interface TaskPatch {
  title?: string;
  description?: string;
  kind?: TaskKind;
  status?: TaskStatus;
  priority?: number;
  result?: string | null;
  blockedReason?: string | null;
  helpRequestId?: string | null;
  notBefore?: Date | string | null;
  attempts?: number;
  startedAt?: Date | null;
  finishedAt?: Date | null;
}
export interface NewRun {
  campaignId: string | null;
  taskId?: string | null;
  kind: RunKind;
  title: string;
  provider?: ProviderId | null;
  model?: string | null;
}
export interface RunPatch {
  status?: RunStatus;
  provider?: ProviderId | null;
  model?: string | null;
  steps?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  summary?: string | null;
  error?: string | null;
  endedAt?: Date | null;
}
export interface NewStep {
  runId: string;
  index: number;
  note: string;
  actions: StepAction[];
  url?: string | null;
  costUsd?: number;
}
export interface NewEvent {
  type: string;
  level?: EventLevel;
  campaignId?: string | null;
  runId?: string | null;
  title: string;
  data?: Record<string, unknown>;
}
export interface NewMemory {
  campaignId?: string | null;
  kind: MemoryKind;
  title: string;
  content: string;
  tags?: string[];
  source?: string | null;
  importance?: number;
  createdBy?: Memory['createdBy'];
}
export interface MemoryPatch {
  kind?: MemoryKind;
  title?: string;
  content?: string;
  tags?: string[];
  source?: string | null;
  importance?: number;
  status?: Memory['status'];
  campaignId?: string | null;
}
export interface NewHelp {
  campaignId?: string | null;
  runId?: string | null;
  taskId?: string | null;
  kind: HelpKind;
  title: string;
  detail?: string;
  url?: string | null;
  options?: string[];
  action?: HelpAction | null;
}
export interface NewLead {
  campaignId: string;
  name?: string;
  email?: string;
  phone?: string;
  message?: string;
  source?: string;
  data?: Record<string, unknown>;
}
export interface LeadPatchRow {
  name?: string;
  email?: string;
  phone?: string;
  status?: LeadStatus;
  value?: number | null;
  notes?: string;
}
export interface NewPage {
  campaignId: string;
  slug: string;
  title: string;
  html: string;
  status?: LandingPage['status'];
}
export interface NewLink {
  campaignId: string;
  targetUrl: string;
  label?: string;
  channel?: string;
}
export interface NewConversion {
  campaignId: string;
  leadId?: string | null;
  amount?: number | null;
  currency?: string;
  source?: string;
  note?: string;
}
export interface NewAccount {
  campaignId?: string | null;
  site: string;
  label?: string;
  username?: string;
  password?: string | null;
  loginUrl?: string | null;
  status?: AccountEntry['status'];
  notes?: string;
  createdBy?: AccountEntry['createdBy'];
}
export interface AccountPatch {
  campaignId?: string | null;
  site?: string;
  label?: string;
  username?: string;
  /** undefined = keep, null = clear. */
  password?: string | null;
  loginUrl?: string | null;
  status?: AccountEntry['status'];
  notes?: string;
}
export interface NewUsage {
  runId?: string | null;
  campaignId?: string | null;
  provider: ProviderId;
  model: string;
  role?: string;
  inputTokens: number;
  cachedTokens?: number;
  outputTokens: number;
  costUsd: number;
  /** Who billed the call (default 'keys': the owner's own key). */
  billing?: AiSource;
}

export interface ReposOptions {
  /** Absolute origin used to build public URLs in DTOs (pages, links). */
  publicBaseUrl: () => string;
}

export type Repos = ReturnType<typeof createRepos>;

// ───────────────────────────────────────────────────────────── implementation

export function createRepos(db: Db, box: CryptoBox, opts: ReposOptions) {
  const base = () => opts.publicBaseUrl().replace(/\/+$/, '');

  const toPage = (r: Row): LandingPage => ({
    id: r.id,
    campaignId: r.campaign_id,
    slug: r.slug,
    title: r.title,
    status: r.status,
    views: r.views,
    submissions: r.submissions,
    url: `${base()}/p/${r.slug}`,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  });
  const toPageDetail = (r: Row): LandingPageDetail => ({ ...toPage(r), html: r.html });
  const toLink = (r: Row): TrackedLink => ({
    id: r.id,
    campaignId: r.campaign_id,
    code: r.code,
    targetUrl: r.target_url,
    label: r.label,
    channel: r.channel,
    clicks: r.clicks,
    url: `${base()}/r/${r.code}`,
    createdAt: iso(r.created_at),
  });

  const PAGE_COLS = 'id, campaign_id, slug, title, status, views, submissions, created_at, updated_at';
  const FILE_COLS = 'id, campaign_id, name, mime, size, kind, is_public, (text_extract IS NOT NULL AND text_extract <> \'\') AS has_text, created_at';

  const kv = {
    async get<T>(key: string): Promise<T | null> {
      const rows = await db.query<{ value: T }>('SELECT value FROM kv WHERE key = $1', [key]);
      return rows[0] ? rows[0].value : null;
    },
    async set(key: string, value: unknown): Promise<void> {
      await db.query(
        `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [key, JSON.stringify(value)],
      );
    },
    async delete(key: string): Promise<void> {
      await db.query('DELETE FROM kv WHERE key = $1', [key]);
    },
  };

  const secrets = {
    /** Decrypted value, or null when missing or undecryptable (key changed). */
    async get(name: string): Promise<string | null> {
      const rows = await db.query<{ ciphertext: string }>('SELECT ciphertext FROM secrets WHERE name = $1', [name]);
      if (!rows[0]) return null;
      try {
        return box.decryptString(rows[0].ciphertext);
      } catch (err) {
        if (err instanceof DecryptError) {
          log.warn(`secret "${name}" could not be decrypted (encryption key changed?) - treating as missing`);
          return null;
        }
        throw err;
      }
    },
    async set(name: string, value: string): Promise<void> {
      const hint = value.length > 8 ? value.slice(-4) : null;
      await db.query(
        `INSERT INTO secrets (name, ciphertext, hint, updated_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (name) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, hint = EXCLUDED.hint, updated_at = now()`,
        [name, box.encrypt(value), hint],
      );
    },
    async info(name: string): Promise<{ hint: string | null; updatedAt: string } | null> {
      const rows = await db.query<Row>('SELECT hint, updated_at FROM secrets WHERE name = $1', [name]);
      return rows[0] ? { hint: rows[0].hint, updatedAt: iso(rows[0].updated_at) } : null;
    },
    async delete(name: string): Promise<void> {
      await db.query('DELETE FROM secrets WHERE name = $1', [name]);
    },
  };

  const blobs = {
    async get(key: string): Promise<Buffer | null> {
      const rows = await db.query<{ data: Buffer }>('SELECT data FROM blobs WHERE key = $1', [key]);
      return rows[0] ? Buffer.from(rows[0].data) : null;
    },
    async set(key: string, data: Buffer): Promise<void> {
      await db.query(
        `INSERT INTO blobs (key, data, updated_at) VALUES ($1, $2, now())
         ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [key, data],
      );
    },
    async updatedAt(key: string): Promise<string | null> {
      const rows = await db.query<Row>('SELECT updated_at FROM blobs WHERE key = $1', [key]);
      return rows[0] ? iso(rows[0].updated_at) : null;
    },
    async delete(key: string): Promise<void> {
      await db.query('DELETE FROM blobs WHERE key = $1', [key]);
    },
  };

  const campaigns = {
    async list(opts: { includeArchived?: boolean } = {}): Promise<Campaign[]> {
      const rows = await db.query<Row>(
        `SELECT * FROM campaigns ${opts.includeArchived ? '' : "WHERE status <> 'archived'"} ORDER BY created_at`,
      );
      return rows.map(toCampaign);
    },
    async get(id: string): Promise<Campaign | null> {
      const rows = await db.query<Row>('SELECT * FROM campaigns WHERE id = $1', [id]);
      return rows[0] ? toCampaign(rows[0]) : null;
    },
    async create(input: NewCampaign): Promise<Campaign> {
      const rows = await db.query<Row>(
        `INSERT INTO campaigns (id, name, status, source_url, goal, cta_url, notes, webhook_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [
          newId('cmp'),
          input.name,
          input.status ?? 'draft',
          input.sourceUrl ?? null,
          input.goal ?? '',
          input.ctaUrl ?? null,
          input.notes ?? '',
          randomToken(16),
        ],
      );
      return toCampaign(rows[0]!);
    },
    async update(id: string, patch: CampaignPatch): Promise<Campaign | null> {
      const set = buildSet(
        patch as Record<string, unknown>,
        {
          name: 'name',
          status: 'status',
          sourceUrl: 'source_url',
          goal: 'goal',
          ctaUrl: 'cta_url',
          notes: 'notes',
          brief: 'brief',
          strategy: 'strategy',
          onboardedAt: 'onboarded_at',
          lastReviewAt: 'last_review_at',
          lastLearnAt: 'last_learn_at',
        },
        ['brief'],
      );
      if (!set) return campaigns.get(id);
      const rows = await db.query<Row>(
        `UPDATE campaigns SET ${set.sql}, updated_at = now() WHERE id = $${set.params.length + 1} RETURNING *`,
        [...set.params, id],
      );
      return rows[0] ? toCampaign(rows[0]) : null;
    },
    async delete(id: string): Promise<void> {
      await db.query('DELETE FROM campaigns WHERE id = $1', [id]);
    },
  };

  const files = {
    async create(input: NewFile): Promise<FileMeta> {
      const rows = await db.query<Row>(
        `INSERT INTO files (id, campaign_id, name, mime, size, kind, is_public, data, text_extract, meta)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb) RETURNING ${FILE_COLS}`,
        [
          newId('fil'),
          input.campaignId,
          input.name,
          input.mime,
          input.data.length,
          input.kind ?? 'upload',
          input.isPublic ?? false,
          input.data,
          input.textExtract ?? null,
          JSON.stringify(input.meta ?? {}),
        ],
      );
      return toFileMeta(rows[0]!);
    },
    async get(id: string): Promise<FileMeta | null> {
      const rows = await db.query<Row>(`SELECT ${FILE_COLS} FROM files WHERE id = $1`, [id]);
      return rows[0] ? toFileMeta(rows[0]) : null;
    },
    async getData(id: string): Promise<Buffer | null> {
      const rows = await db.query<{ data: Buffer }>('SELECT data FROM files WHERE id = $1', [id]);
      return rows[0] ? Buffer.from(rows[0].data) : null;
    },
    async getText(id: string): Promise<string | null> {
      const rows = await db.query<{ text_extract: string | null }>('SELECT text_extract FROM files WHERE id = $1', [id]);
      return rows[0]?.text_extract ?? null;
    },
    async setText(id: string, text: string | null): Promise<void> {
      await db.query('UPDATE files SET text_extract = $2 WHERE id = $1', [id, text]);
    },
    async list(filter: { campaignId?: string | null; kind?: FileKind } = {}): Promise<FileMeta[]> {
      const where: string[] = [];
      const params: unknown[] = [];
      if (filter.campaignId !== undefined) {
        if (filter.campaignId === null) where.push('campaign_id IS NULL');
        else {
          params.push(filter.campaignId);
          where.push(`campaign_id = $${params.length}`);
        }
      }
      if (filter.kind) {
        params.push(filter.kind);
        where.push(`kind = $${params.length}`);
      }
      const rows = await db.query<Row>(
        `SELECT ${FILE_COLS} FROM files ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at`,
        params,
      );
      return rows.map(toFileMeta);
    },
    async delete(id: string): Promise<void> {
      await db.query('DELETE FROM files WHERE id = $1', [id]);
    },
  };

  const tasks = {
    async create(input: NewTask): Promise<Task> {
      const rows = await db.query<Row>(
        `INSERT INTO tasks (id, campaign_id, title, description, kind, status, priority, created_by, not_before)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [
          newId('tsk'),
          input.campaignId,
          input.title,
          input.description ?? '',
          input.kind ?? 'other',
          input.status ?? 'todo',
          Math.round(input.priority ?? 50),
          input.createdBy ?? 'agent',
          input.notBefore ? new Date(input.notBefore) : null,
        ],
      );
      return toTask(rows[0]!);
    },
    async get(id: string): Promise<Task | null> {
      const rows = await db.query<Row>('SELECT * FROM tasks WHERE id = $1', [id]);
      return rows[0] ? toTask(rows[0]) : null;
    },
    async list(filter: { campaignId?: string; status?: TaskStatus[]; limit?: number } = {}): Promise<Task[]> {
      const where: string[] = [];
      const params: unknown[] = [];
      if (filter.campaignId) {
        params.push(filter.campaignId);
        where.push(`campaign_id = $${params.length}`);
      }
      if (filter.status?.length) {
        where.push(`status IN (${placeholders(filter.status.length, params.length + 1)})`);
        params.push(...filter.status);
      }
      params.push(Math.min(filter.limit ?? 200, 1000));
      const rows = await db.query<Row>(
        `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY (status IN ('in_progress')) DESC, (status = 'todo') DESC, priority DESC, updated_at DESC
         LIMIT $${params.length}`,
        params,
      );
      return rows.map(toTask);
    },
    async update(id: string, patch: TaskPatch): Promise<Task | null> {
      const normalized: Record<string, unknown> = { ...patch };
      if (patch.notBefore !== undefined) normalized.notBefore = patch.notBefore ? new Date(patch.notBefore) : null;
      const set = buildSet(normalized, {
        title: 'title',
        description: 'description',
        kind: 'kind',
        status: 'status',
        priority: 'priority',
        result: 'result',
        blockedReason: 'blocked_reason',
        helpRequestId: 'help_request_id',
        notBefore: 'not_before',
        attempts: 'attempts',
        startedAt: 'started_at',
        finishedAt: 'finished_at',
      });
      if (!set) return tasks.get(id);
      const rows = await db.query<Row>(
        `UPDATE tasks SET ${set.sql}, updated_at = now() WHERE id = $${set.params.length + 1} RETURNING *`,
        [...set.params, id],
      );
      return rows[0] ? toTask(rows[0]) : null;
    },
    async delete(id: string): Promise<void> {
      await db.query('DELETE FROM tasks WHERE id = $1', [id]);
    },
    /** Highest-priority task that may start now. */
    async nextRunnable(campaignId: string): Promise<Task | null> {
      const rows = await db.query<Row>(
        `SELECT * FROM tasks
         WHERE campaign_id = $1 AND status = 'todo' AND (not_before IS NULL OR not_before <= now())
         ORDER BY priority DESC, created_at ASC LIMIT 1`,
        [campaignId],
      );
      return rows[0] ? toTask(rows[0]) : null;
    },
    /** The owner asked for work now: todo tasks waiting out a retry delay become runnable at once. Returns how many. */
    async clearWaits(campaignIds: string[]): Promise<number> {
      if (campaignIds.length === 0) return 0;
      const rows = await db.query<Row>(
        `UPDATE tasks SET not_before = NULL, updated_at = now()
         WHERE status = 'todo' AND not_before > now() AND campaign_id = ANY($1::text[]) RETURNING id`,
        [campaignIds],
      );
      return rows.length;
    },
    /** Earliest future not_before among todo tasks (when the campaign next has something to do). */
    async nextScheduled(campaignId?: string): Promise<string | null> {
      const rows = await db.query<Row>(
        `SELECT min(not_before) AS at FROM tasks
         WHERE status = 'todo' AND not_before > now() ${campaignId ? 'AND campaign_id = $1' : ''}`,
        campaignId ? [campaignId] : [],
      );
      return isoOrNull(rows[0]?.at);
    },
    async counts(campaignId: string): Promise<Record<TaskStatus, number>> {
      const rows = await db.query<{ status: TaskStatus; n: number }>(
        'SELECT status, count(*)::int AS n FROM tasks WHERE campaign_id = $1 GROUP BY status',
        [campaignId],
      );
      const out: Record<TaskStatus, number> = { todo: 0, in_progress: 0, blocked: 0, done: 0, failed: 0, cancelled: 0 };
      for (const r of rows) out[r.status] = r.n;
      return out;
    },
    /** After a crash: tasks left "in_progress" go back to "todo". Returns how many. */
    async resetInProgress(): Promise<number> {
      const rows = await db.query<Row>(
        `UPDATE tasks SET status = 'todo', updated_at = now() WHERE status = 'in_progress' RETURNING id`,
      );
      return rows.length;
    },
  };

  const runs = {
    async create(input: NewRun): Promise<Run> {
      const rows = await db.query<Row>(
        `INSERT INTO runs (id, campaign_id, task_id, kind, title, provider, model)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [newId('run'), input.campaignId, input.taskId ?? null, input.kind, input.title, input.provider ?? null, input.model ?? null],
      );
      return toRun(rows[0]!);
    },
    async get(id: string): Promise<Run | null> {
      const rows = await db.query<Row>('SELECT * FROM runs WHERE id = $1', [id]);
      return rows[0] ? toRun(rows[0]) : null;
    },
    async list(filter: { campaignId?: string; taskId?: string; limit?: number } = {}): Promise<Run[]> {
      const where: string[] = [];
      const params: unknown[] = [];
      if (filter.campaignId) {
        params.push(filter.campaignId);
        where.push(`campaign_id = $${params.length}`);
      }
      if (filter.taskId) {
        params.push(filter.taskId);
        where.push(`task_id = $${params.length}`);
      }
      params.push(Math.min(filter.limit ?? 50, 500));
      const rows = await db.query<Row>(
        `SELECT * FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map(toRun);
    },
    async update(id: string, patch: RunPatch): Promise<Run | null> {
      const set = buildSet(patch as Record<string, unknown>, {
        status: 'status',
        provider: 'provider',
        model: 'model',
        steps: 'steps',
        inputTokens: 'input_tokens',
        outputTokens: 'output_tokens',
        costUsd: 'cost_usd',
        summary: 'summary',
        error: 'error',
        endedAt: 'ended_at',
      });
      if (!set) return runs.get(id);
      const rows = await db.query<Row>(`UPDATE runs SET ${set.sql} WHERE id = $${set.params.length + 1} RETURNING *`, [
        ...set.params,
        id,
      ]);
      return rows[0] ? toRun(rows[0]) : null;
    },
    /** Resumable loop state (plan, scratch notes...). */
    async getState<T>(id: string): Promise<T | null> {
      const rows = await db.query<{ state: T }>('SELECT state FROM runs WHERE id = $1', [id]);
      return rows[0]?.state ?? null;
    },
    async setState(id: string, state: unknown): Promise<void> {
      await db.query('UPDATE runs SET state = $2::jsonb WHERE id = $1', [id, JSON.stringify(state)]);
    },
    async addStep(input: NewStep): Promise<RunStep> {
      const rows = await db.query<Row>(
        `INSERT INTO run_steps (id, run_id, idx, note, actions, url, cost_usd)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7) RETURNING *`,
        [newId('stp'), input.runId, input.index, input.note, JSON.stringify(input.actions), input.url ?? null, input.costUsd ?? 0],
      );
      return toStep(rows[0]!);
    },
    async steps(runId: string): Promise<RunStep[]> {
      const rows = await db.query<Row>('SELECT * FROM run_steps WHERE run_id = $1 ORDER BY idx', [runId]);
      return rows.map(toStep);
    },
    /** After a crash: runs left "running" become "interrupted". Returns how many. */
    async markInterrupted(): Promise<number> {
      const rows = await db.query<Row>(
        `UPDATE runs SET status = 'interrupted', ended_at = now(), error = coalesce(error, 'The server restarted during this run')
         WHERE status = 'running' RETURNING id`,
      );
      return rows.length;
    },
  };

  const events = {
    async add(input: NewEvent): Promise<AgentEvent> {
      const rows = await db.query<Row>(
        `INSERT INTO events (type, level, campaign_id, run_id, title, data)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING *`,
        [input.type, input.level ?? 'info', input.campaignId ?? null, input.runId ?? null, input.title, JSON.stringify(input.data ?? {})],
      );
      return toEvent(rows[0]!);
    },
    /** Newest first. */
    async list(filter: { afterId?: number; beforeId?: number; campaignId?: string; types?: string[]; limit?: number } = {}): Promise<AgentEvent[]> {
      const where: string[] = [];
      const params: unknown[] = [];
      if (filter.afterId !== undefined) {
        params.push(filter.afterId);
        where.push(`id > $${params.length}`);
      }
      if (filter.beforeId !== undefined) {
        params.push(filter.beforeId);
        where.push(`id < $${params.length}`);
      }
      if (filter.campaignId) {
        params.push(filter.campaignId);
        where.push(`(campaign_id = $${params.length} OR campaign_id IS NULL)`);
      }
      if (filter.types?.length) {
        where.push(`type IN (${placeholders(filter.types.length, params.length + 1)})`);
        params.push(...filter.types);
      }
      params.push(Math.min(filter.limit ?? 100, 500));
      const rows = await db.query<Row>(
        `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map(toEvent);
    },
    /** Keep only the newest `keep` events. */
    async prune(keep = 5000): Promise<void> {
      await db.query('DELETE FROM events WHERE id <= (SELECT coalesce(max(id), 0) FROM events) - $1', [keep]);
    },
  };

  const memories = {
    async create(input: NewMemory): Promise<Memory> {
      const tags = (input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 12);
      const rows = await db.query<Row>(
        `INSERT INTO memories (id, campaign_id, kind, title, content, tags, tags_text, source, importance, created_by)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10) RETURNING *`,
        [
          newId('mem'),
          input.campaignId ?? null,
          input.kind,
          input.title,
          input.content,
          JSON.stringify(tags),
          tags.join(' '),
          input.source ?? null,
          Math.min(5, Math.max(1, Math.round(input.importance ?? 3))),
          input.createdBy ?? 'agent',
        ],
      );
      return toMemory(rows[0]!);
    },
    async get(id: string): Promise<Memory | null> {
      const rows = await db.query<Row>('SELECT * FROM memories WHERE id = $1', [id]);
      return rows[0] ? toMemory(rows[0]) : null;
    },
    /**
     * Most important / most recent first. `campaignId` selects that campaign's memories plus global ones
     * (campaign_id IS NULL); omit it to list everything.
     */
    async list(filter: { campaignId?: string | null; kinds?: MemoryKind[]; status?: Memory['status'] | 'all'; limit?: number } = {}): Promise<Memory[]> {
      const where: string[] = [];
      const params: unknown[] = [];
      if (filter.campaignId) {
        params.push(filter.campaignId);
        where.push(`(campaign_id = $${params.length} OR campaign_id IS NULL)`);
      } else if (filter.campaignId === null) {
        where.push('campaign_id IS NULL');
      }
      if (filter.kinds?.length) {
        where.push(`kind IN (${placeholders(filter.kinds.length, params.length + 1)})`);
        params.push(...filter.kinds);
      }
      const status = filter.status ?? 'active';
      if (status !== 'all') {
        params.push(status);
        where.push(`status = $${params.length}`);
      }
      params.push(Math.min(filter.limit ?? 200, 1000));
      const rows = await db.query<Row>(
        `SELECT * FROM memories ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY importance DESC, updated_at DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map(toMemory);
    },
    /** Full-text search (any-word match, ranked by relevance and importance) with a substring fallback. */
    async search(filter: { query: string; campaignId?: string | null; kinds?: MemoryKind[]; limit?: number }): Promise<Memory[]> {
      const words = Array.from(
        new Set(
          filter.query
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, ' ')
            .split(/\s+/)
            .filter((w) => w.length >= 3),
        ),
      ).slice(0, 16);
      const limit = Math.min(filter.limit ?? 8, 50);
      const scope: string[] = ["status = 'active'"];
      const scopeParams: unknown[] = [];
      if (filter.campaignId) {
        scopeParams.push(filter.campaignId);
        scope.push(`(campaign_id = $${scopeParams.length} OR campaign_id IS NULL)`);
      }
      if (filter.kinds?.length) {
        scope.push(`kind IN (${placeholders(filter.kinds.length, scopeParams.length + 1)})`);
        scopeParams.push(...filter.kinds);
      }
      if (words.length > 0) {
        const qIdx = scopeParams.length + 1;
        const rows = await db.query<Row>(
          `SELECT m.*, ts_rank(m.tsv, q) * (1 + m.importance / 5.0) AS score
           FROM memories m, websearch_to_tsquery('english', $${qIdx}) q
           WHERE ${scope.join(' AND ')} AND m.tsv @@ q
           ORDER BY score DESC, m.updated_at DESC LIMIT $${qIdx + 1}`,
          [...scopeParams, words.join(' OR '), limit],
        );
        if (rows.length > 0) return rows.map(toMemory);
      }
      const needle = filter.query.trim().slice(0, 80);
      if (!needle) return [];
      const lIdx = scopeParams.length + 1;
      const rows = await db.query<Row>(
        `SELECT * FROM memories WHERE ${scope.join(' AND ')}
           AND (title ILIKE $${lIdx} OR content ILIKE $${lIdx} OR tags_text ILIKE $${lIdx})
         ORDER BY importance DESC, updated_at DESC LIMIT $${lIdx + 1}`,
        [...scopeParams, `%${needle.replace(/[%_\\]/g, '\\$&')}%`, limit],
      );
      return rows.map(toMemory);
    },
    async update(id: string, patch: MemoryPatch): Promise<Memory | null> {
      const normalized: Record<string, unknown> = { ...patch };
      if (patch.tags) {
        const tags = patch.tags.map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 12);
        normalized.tags = tags;
        normalized.tagsText = tags.join(' ');
      }
      if (patch.importance !== undefined) normalized.importance = Math.min(5, Math.max(1, Math.round(patch.importance)));
      const set = buildSet(
        normalized,
        {
          kind: 'kind',
          title: 'title',
          content: 'content',
          tags: 'tags',
          tagsText: 'tags_text',
          source: 'source',
          importance: 'importance',
          status: 'status',
          campaignId: 'campaign_id',
        },
        ['tags'],
      );
      if (!set) return memories.get(id);
      const rows = await db.query<Row>(
        `UPDATE memories SET ${set.sql}, updated_at = now() WHERE id = $${set.params.length + 1} RETURNING *`,
        [...set.params, id],
      );
      return rows[0] ? toMemory(rows[0]) : null;
    },
    async delete(id: string): Promise<void> {
      await db.query('DELETE FROM memories WHERE id = $1', [id]);
    },
    /** Record that memories were shown to the model (drives "uses"). */
    async touch(ids: string[]): Promise<void> {
      if (ids.length === 0) return;
      await db.query(
        `UPDATE memories SET uses = uses + 1, last_used_at = now() WHERE id IN (${placeholders(ids.length, 1)})`,
        ids,
      );
    },
    async count(filter: { createdBy?: Memory['createdBy'] } = {}): Promise<number> {
      const rows = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM memories ${filter.createdBy ? 'WHERE created_by = $1' : ''}`,
        filter.createdBy ? [filter.createdBy] : [],
      );
      return rows[0]?.n ?? 0;
    },
  };

  const help = {
    async create(input: NewHelp): Promise<HelpRequest> {
      const rows = await db.query<Row>(
        `INSERT INTO help_requests (id, campaign_id, run_id, task_id, kind, title, detail, url, options, action)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb) RETURNING *`,
        [
          newId('hlp'),
          input.campaignId ?? null,
          input.runId ?? null,
          input.taskId ?? null,
          input.kind,
          input.title,
          input.detail ?? '',
          input.url ?? null,
          JSON.stringify(input.options ?? []),
          input.action ? JSON.stringify(input.action) : null,
        ],
      );
      return toHelp(rows[0]!);
    },
    async get(id: string): Promise<HelpRequest | null> {
      const rows = await db.query<Row>('SELECT * FROM help_requests WHERE id = $1', [id]);
      return rows[0] ? toHelp(rows[0]) : null;
    },
    async list(filter: { status?: HelpRequest['status'] | 'all'; campaignId?: string; limit?: number } = {}): Promise<HelpRequest[]> {
      const where: string[] = [];
      const params: unknown[] = [];
      const status = filter.status ?? 'open';
      if (status !== 'all') {
        params.push(status);
        where.push(`status = $${params.length}`);
      }
      if (filter.campaignId) {
        params.push(filter.campaignId);
        where.push(`(campaign_id = $${params.length} OR campaign_id IS NULL)`);
      }
      params.push(Math.min(filter.limit ?? 100, 500));
      const rows = await db.query<Row>(
        `SELECT * FROM help_requests ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map(toHelp);
    },
    /** Marks an OPEN request resolved; returns null when it does not exist or is no longer open. */
    async resolve(id: string, response: string): Promise<HelpRequest | null> {
      const rows = await db.query<Row>(
        `UPDATE help_requests SET status = 'resolved', response = $2, resolved_at = now()
         WHERE id = $1 AND status = 'open' RETURNING *`,
        [id, response],
      );
      return rows[0] ? toHelp(rows[0]) : null;
    },
    async dismiss(id: string): Promise<HelpRequest | null> {
      const rows = await db.query<Row>(
        `UPDATE help_requests SET status = 'dismissed', resolved_at = now() WHERE id = $1 AND status = 'open' RETURNING *`,
        [id],
      );
      return rows[0] ? toHelp(rows[0]) : null;
    },
    async openCount(): Promise<number> {
      const rows = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM help_requests WHERE status = 'open'`);
      return rows[0]?.n ?? 0;
    },
  };

  const messages = {
    async add(input: { campaignId: string | null; role: ChatMessage['role']; content: string }): Promise<ChatMessage> {
      const rows = await db.query<Row>(
        `INSERT INTO messages (id, campaign_id, role, content, seen_by_agent) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [newId('msg'), input.campaignId, input.role, input.content, input.role === 'agent'],
      );
      return toMessage(rows[0]!);
    },
    /** Oldest first; the newest `limit` messages. campaignId filters to that campaign plus global messages. */
    async list(filter: { campaignId?: string | null; limit?: number } = {}): Promise<ChatMessage[]> {
      const params: unknown[] = [];
      let where = '';
      if (filter.campaignId) {
        params.push(filter.campaignId);
        where = `WHERE (campaign_id = $1 OR campaign_id IS NULL)`;
      }
      params.push(Math.min(filter.limit ?? 100, 500));
      const rows = await db.query<Row>(
        `SELECT * FROM (SELECT * FROM messages ${where} ORDER BY seq DESC LIMIT $${params.length}) m ORDER BY seq ASC`,
        params,
      );
      return rows.map(toMessage);
    },
    /** Owner messages the agent has not processed yet, oldest first. */
    async unseenByAgent(): Promise<ChatMessage[]> {
      const rows = await db.query<Row>(`SELECT * FROM messages WHERE role = 'owner' AND seen_by_agent = false ORDER BY seq ASC`);
      return rows.map(toMessage);
    },
    async markSeen(ids: string[]): Promise<void> {
      if (ids.length === 0) return;
      await db.query(`UPDATE messages SET seen_by_agent = true WHERE id IN (${placeholders(ids.length, 1)})`, ids);
    },
  };

  const leads = {
    async create(input: NewLead): Promise<Lead> {
      const rows = await db.query<Row>(
        `INSERT INTO leads (id, campaign_id, name, email, phone, message, source, data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING *`,
        [
          newId('led'),
          input.campaignId,
          input.name ?? '',
          input.email ?? '',
          input.phone ?? '',
          input.message ?? '',
          input.source ?? '',
          JSON.stringify(input.data ?? {}),
        ],
      );
      return toLead(rows[0]!);
    },
    async get(id: string): Promise<Lead | null> {
      const rows = await db.query<Row>('SELECT * FROM leads WHERE id = $1', [id]);
      return rows[0] ? toLead(rows[0]) : null;
    },
    async list(filter: { campaignId?: string; status?: LeadStatus; limit?: number } = {}): Promise<Lead[]> {
      const where: string[] = [];
      const params: unknown[] = [];
      if (filter.campaignId) {
        params.push(filter.campaignId);
        where.push(`campaign_id = $${params.length}`);
      }
      if (filter.status) {
        params.push(filter.status);
        where.push(`status = $${params.length}`);
      }
      params.push(Math.min(filter.limit ?? 200, 5000));
      const rows = await db.query<Row>(
        `SELECT * FROM leads ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map(toLead);
    },
    async update(id: string, patch: LeadPatchRow): Promise<Lead | null> {
      const set = buildSet(patch as Record<string, unknown>, {
        name: 'name',
        email: 'email',
        phone: 'phone',
        status: 'status',
        value: 'value',
        notes: 'notes',
      });
      if (!set) return leads.get(id);
      const rows = await db.query<Row>(
        `UPDATE leads SET ${set.sql}, updated_at = now() WHERE id = $${set.params.length + 1} RETURNING *`,
        [...set.params, id],
      );
      return rows[0] ? toLead(rows[0]) : null;
    },
    async delete(id: string): Promise<void> {
      await db.query('DELETE FROM leads WHERE id = $1', [id]);
    },
  };

  const pages = {
    async create(input: NewPage): Promise<LandingPageDetail> {
      const rows = await db.query<Row>(
        `INSERT INTO pages (id, campaign_id, slug, title, html, status) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [newId('pag'), input.campaignId, input.slug, input.title, input.html, input.status ?? 'draft'],
      );
      return toPageDetail(rows[0]!);
    },
    async get(id: string): Promise<LandingPageDetail | null> {
      const rows = await db.query<Row>('SELECT * FROM pages WHERE id = $1', [id]);
      return rows[0] ? toPageDetail(rows[0]) : null;
    },
    async getBySlug(slug: string): Promise<LandingPageDetail | null> {
      const rows = await db.query<Row>('SELECT * FROM pages WHERE slug = $1', [slug]);
      return rows[0] ? toPageDetail(rows[0]) : null;
    },
    async list(filter: { campaignId?: string } = {}): Promise<LandingPage[]> {
      const rows = await db.query<Row>(
        `SELECT ${PAGE_COLS} FROM pages ${filter.campaignId ? 'WHERE campaign_id = $1' : ''} ORDER BY updated_at DESC`,
        filter.campaignId ? [filter.campaignId] : [],
      );
      return rows.map(toPage);
    },
    async update(id: string, patch: { title?: string; html?: string; status?: LandingPage['status']; slug?: string }): Promise<LandingPageDetail | null> {
      const set = buildSet(patch as Record<string, unknown>, { title: 'title', html: 'html', status: 'status', slug: 'slug' });
      if (!set) return pages.get(id);
      const rows = await db.query<Row>(
        `UPDATE pages SET ${set.sql}, updated_at = now() WHERE id = $${set.params.length + 1} RETURNING *`,
        [...set.params, id],
      );
      return rows[0] ? toPageDetail(rows[0]) : null;
    },
    async delete(id: string): Promise<void> {
      await db.query('DELETE FROM pages WHERE id = $1', [id]);
    },
    async bumpViews(id: string): Promise<void> {
      await db.query('UPDATE pages SET views = views + 1 WHERE id = $1', [id]);
    },
    async bumpSubmissions(id: string): Promise<void> {
      await db.query('UPDATE pages SET submissions = submissions + 1 WHERE id = $1', [id]);
    },
  };

  const links = {
    async create(input: NewLink): Promise<TrackedLink> {
      // Short code; retry on the (unlikely) unique collision.
      for (let attempt = 0; ; attempt++) {
        const code = newId('x', 7).slice(2);
        try {
          const rows = await db.query<Row>(
            `INSERT INTO links (id, campaign_id, code, target_url, label, channel) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
            [newId('lnk'), input.campaignId, code, input.targetUrl, input.label ?? '', (input.channel ?? '').toLowerCase()],
          );
          return toLink(rows[0]!);
        } catch (err) {
          if (attempt >= 3) throw err;
        }
      }
    },
    async get(id: string): Promise<TrackedLink | null> {
      const rows = await db.query<Row>('SELECT * FROM links WHERE id = $1', [id]);
      return rows[0] ? toLink(rows[0]) : null;
    },
    async getByCode(code: string): Promise<TrackedLink | null> {
      const rows = await db.query<Row>('SELECT * FROM links WHERE code = $1', [code]);
      return rows[0] ? toLink(rows[0]) : null;
    },
    async list(filter: { campaignId?: string } = {}): Promise<TrackedLink[]> {
      const rows = await db.query<Row>(
        `SELECT * FROM links ${filter.campaignId ? 'WHERE campaign_id = $1' : ''} ORDER BY created_at DESC`,
        filter.campaignId ? [filter.campaignId] : [],
      );
      return rows.map(toLink);
    },
    async delete(id: string): Promise<void> {
      await db.query('DELETE FROM links WHERE id = $1', [id]);
    },
    async bumpClicks(id: string): Promise<void> {
      await db.query('UPDATE links SET clicks = clicks + 1 WHERE id = $1', [id]);
    },
  };

  const visits = {
    async add(input: { kind: 'view' | 'click'; refId: string; campaignId: string; channel?: string; referrer?: string; visitor?: string }): Promise<void> {
      await db.query(
        `INSERT INTO visits (kind, ref_id, campaign_id, channel, referrer, visitor) VALUES ($1,$2,$3,$4,$5,$6)`,
        [input.kind, input.refId, input.campaignId, input.channel ?? '', (input.referrer ?? '').slice(0, 300), input.visitor ?? ''],
      );
    },
  };

  const conversions = {
    async add(input: NewConversion): Promise<Conversion> {
      const rows = await db.query<Row>(
        `INSERT INTO conversions (id, campaign_id, lead_id, amount, currency, source, note) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [
          newId('cnv'),
          input.campaignId,
          input.leadId ?? null,
          input.amount ?? null,
          (input.currency ?? 'USD').toUpperCase().slice(0, 8),
          input.source ?? 'manual',
          input.note ?? '',
        ],
      );
      return toConversion(rows[0]!);
    },
    async list(filter: { campaignId?: string; limit?: number } = {}): Promise<Conversion[]> {
      const params: unknown[] = [];
      let where = '';
      if (filter.campaignId) {
        params.push(filter.campaignId);
        where = 'WHERE campaign_id = $1';
      }
      params.push(Math.min(filter.limit ?? 200, 2000));
      const rows = await db.query<Row>(`SELECT * FROM conversions ${where} ORDER BY created_at DESC LIMIT $${params.length}`, params);
      return rows.map(toConversion);
    },
  };

  const accounts = {
    async create(input: NewAccount): Promise<AccountEntry> {
      const rows = await db.query<Row>(
        `INSERT INTO accounts (id, campaign_id, site, label, username, secret, login_url, status, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [
          newId('acc'),
          input.campaignId ?? null,
          input.site.toLowerCase().replace(/^www\./, ''),
          input.label ?? '',
          input.username ?? '',
          input.password ? box.encrypt(input.password) : null,
          input.loginUrl ?? null,
          input.status ?? 'active',
          input.notes ?? '',
          input.createdBy ?? 'agent',
        ],
      );
      return toAccount(rows[0]!);
    },
    async get(id: string): Promise<AccountEntry | null> {
      const rows = await db.query<Row>('SELECT * FROM accounts WHERE id = $1', [id]);
      return rows[0] ? toAccount(rows[0]) : null;
    },
    async list(filter: { site?: string } = {}): Promise<AccountEntry[]> {
      const rows = await db.query<Row>(
        `SELECT * FROM accounts ${filter.site ? 'WHERE site = $1 OR site LIKE $2' : ''} ORDER BY site, created_at`,
        filter.site ? [filter.site.toLowerCase().replace(/^www\./, ''), `%.${filter.site.toLowerCase().replace(/^www\./, '')}`] : [],
      );
      return rows.map(toAccount);
    },
    async update(id: string, patch: AccountPatch): Promise<AccountEntry | null> {
      const normalized: Record<string, unknown> = { ...patch };
      delete normalized.password;
      if (patch.site !== undefined) normalized.site = patch.site.toLowerCase().replace(/^www\./, '');
      if (patch.password !== undefined) normalized.secret = patch.password ? box.encrypt(patch.password) : null;
      const set = buildSet(normalized, {
        campaignId: 'campaign_id',
        site: 'site',
        label: 'label',
        username: 'username',
        secret: 'secret',
        loginUrl: 'login_url',
        status: 'status',
        notes: 'notes',
      });
      if (!set) return accounts.get(id);
      const rows = await db.query<Row>(
        `UPDATE accounts SET ${set.sql}, updated_at = now() WHERE id = $${set.params.length + 1} RETURNING *`,
        [...set.params, id],
      );
      return rows[0] ? toAccount(rows[0]) : null;
    },
    async delete(id: string): Promise<void> {
      await db.query('DELETE FROM accounts WHERE id = $1', [id]);
    },
    /** Decrypted credentials. password is '' when none is stored or it cannot be decrypted. */
    async getSecret(id: string): Promise<{ username: string; password: string } | null> {
      const rows = await db.query<Row>('SELECT username, secret FROM accounts WHERE id = $1', [id]);
      if (!rows[0]) return null;
      let password = '';
      if (rows[0].secret) {
        try {
          password = box.decryptString(rows[0].secret);
        } catch {
          password = '';
        }
      }
      return { username: rows[0].username, password };
    },
  };

  const usage = {
    async add(input: NewUsage): Promise<void> {
      await db.query(
        `INSERT INTO usage (run_id, campaign_id, provider, model, role, input_tokens, cached_tokens, output_tokens, cost_usd, billing)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          input.runId ?? null,
          input.campaignId ?? null,
          input.provider,
          input.model,
          input.role ?? '',
          Math.round(input.inputTokens),
          Math.round(input.cachedTokens ?? 0),
          Math.round(input.outputTokens),
          input.costUsd,
          input.billing === 'replit' ? 'replit' : 'keys',
        ],
      );
    },
    /** Total model spend (USD) since `since`. */
    async spentSince(since: Date): Promise<number> {
      const rows = await db.query<{ total: number }>('SELECT coalesce(sum(cost_usd), 0)::float8 AS total FROM usage WHERE ts >= $1', [since]);
      return rows[0]?.total ?? 0;
    },
    /** Calls, tokens and cost per provider, model, role and billing source since `since`, most expensive first. */
    async breakdown(since: Date): Promise<UsageRow[]> {
      const rows = await db.query<{
        provider: string; model: string; role: string; billing: string; calls: number;
        input_tokens: number; cached_tokens: number; output_tokens: number; cost_usd: number;
      }>(
        `SELECT provider, model, role, billing, count(*)::int AS calls,
                coalesce(sum(input_tokens), 0)::float8 AS input_tokens, coalesce(sum(cached_tokens), 0)::float8 AS cached_tokens,
                coalesce(sum(output_tokens), 0)::float8 AS output_tokens, coalesce(sum(cost_usd), 0)::float8 AS cost_usd
         FROM usage WHERE ts >= $1 GROUP BY provider, model, role, billing ORDER BY cost_usd DESC, calls DESC, provider, model, role, billing`,
        [since],
      );
      return rows.map((r) => ({
        provider: r.provider as ProviderId,
        model: r.model,
        role: (MODEL_ROLES as string[]).includes(r.role) ? (r.role as ModelRole) : '',
        calls: r.calls,
        inputTokens: r.input_tokens,
        cachedTokens: r.cached_tokens,
        outputTokens: r.output_tokens,
        costUsd: r.cost_usd,
        billing: r.billing === 'replit' ? ('replit' as const) : ('keys' as const),
      }));
    },
  };

  const metrics = {
    async summary(filter: { campaignId?: string; days?: number }): Promise<MetricsSummary> {
      const days = Math.min(Math.max(Math.round(filter.days ?? 14), 1), 365);
      const now = new Date();
      const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
      const start = new Date(end.getTime() - days * 86_400_000);
      const prevStart = new Date(start.getTime() - days * 86_400_000);
      const cid = filter.campaignId ?? null;
      const scope = cid ? 'AND campaign_id = $3' : '';
      const p = (a: Date, b: Date): unknown[] => (cid ? [a, b, cid] : [a, b]);

      const byDay = async (table: string, tsCol: string, extra = ''): Promise<Map<string, { n: number; total: number }>> => {
        const sum = table === 'conversions' ? 'coalesce(sum(amount), 0)::float8' : table === 'usage' ? 'coalesce(sum(cost_usd), 0)::float8' : '0::float8';
        const rows = await db.query<{ day: string; n: number; total: number }>(
          `SELECT to_char(${tsCol} AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*)::int AS n, ${sum} AS total
           FROM ${table} WHERE ${tsCol} >= $1 AND ${tsCol} < $2 ${scope} ${extra} GROUP BY 1`,
          p(start, end),
        );
        const map = new Map<string, { n: number; total: number }>();
        for (const r of rows) map.set(r.day, { n: r.n, total: r.total });
        return map;
      };
      const total = async (table: string, tsCol: string, a: Date, b: Date, extra = ''): Promise<{ n: number; total: number }> => {
        const sum = table === 'conversions' ? 'coalesce(sum(amount), 0)::float8' : table === 'usage' ? 'coalesce(sum(cost_usd), 0)::float8' : '0::float8';
        const rows = await db.query<{ n: number; total: number }>(
          `SELECT count(*)::int AS n, ${sum} AS total FROM ${table} WHERE ${tsCol} >= $1 AND ${tsCol} < $2 ${scope} ${extra}`,
          p(a, b),
        );
        return rows[0] ?? { n: 0, total: 0 };
      };

      const [views, clicks, leadDays, convDays, costDays] = await Promise.all([
        byDay('visits', 'ts', "AND kind = 'view'"),
        byDay('visits', 'ts', "AND kind = 'click'"),
        byDay('leads', 'created_at'),
        byDay('conversions', 'created_at'),
        byDay('usage', 'ts'),
      ]);
      const [pv, pc, pl, pconv, pcost] = await Promise.all([
        total('visits', 'ts', prevStart, start, "AND kind = 'view'"),
        total('visits', 'ts', prevStart, start, "AND kind = 'click'"),
        total('leads', 'created_at', prevStart, start),
        total('conversions', 'created_at', prevStart, start),
        total('usage', 'ts', prevStart, start),
      ]);

      const series: MetricsPoint[] = [];
      const totals = { views: 0, clicks: 0, leads: 0, conversions: 0, revenue: 0, costUsd: 0 };
      for (let i = 0; i < days; i++) {
        const day = dayKey(new Date(start.getTime() + i * 86_400_000));
        const point: MetricsPoint = {
          day,
          views: views.get(day)?.n ?? 0,
          clicks: clicks.get(day)?.n ?? 0,
          leads: leadDays.get(day)?.n ?? 0,
          conversions: convDays.get(day)?.n ?? 0,
          revenue: convDays.get(day)?.total ?? 0,
          costUsd: costDays.get(day)?.total ?? 0,
        };
        series.push(point);
        totals.views += point.views;
        totals.clicks += point.clicks;
        totals.leads += point.leads;
        totals.conversions += point.conversions;
        totals.revenue += point.revenue;
        totals.costUsd += point.costUsd;
      }

      const channelClicks = await db.query<{ channel: string; n: number }>(
        `SELECT channel, count(*)::int AS n FROM visits WHERE ts >= $1 AND ts < $2 ${scope} AND kind = 'click' GROUP BY channel`,
        p(start, end),
      );
      const channelLeads = await db.query<{ channel: string; n: number }>(
        `SELECT coalesce(nullif(data->>'channel', ''), 'direct') AS channel, count(*)::int AS n
         FROM leads WHERE created_at >= $1 AND created_at < $2 ${scope} GROUP BY 1`,
        p(start, end),
      );
      const channels = new Map<string, { channel: string; clicks: number; leads: number }>();
      for (const r of channelClicks) {
        const key = r.channel || 'direct';
        channels.set(key, { channel: key, clicks: r.n, leads: 0 });
      }
      for (const r of channelLeads) {
        const cur = channels.get(r.channel) ?? { channel: r.channel, clicks: 0, leads: 0 };
        cur.leads = r.n;
        channels.set(r.channel, cur);
      }

      const topLinks = await db.query<{ code: string; label: string; channel: string; clicks: number }>(
        `SELECT code, label, channel, clicks FROM links ${cid ? 'WHERE campaign_id = $1' : ''} ORDER BY clicks DESC, created_at DESC LIMIT 10`,
        cid ? [cid] : [],
      );
      const topPages = await db.query<{ slug: string; title: string; views: number; submissions: number }>(
        `SELECT slug, title, views, submissions FROM pages ${cid ? 'WHERE campaign_id = $1' : ''} ORDER BY views DESC, updated_at DESC LIMIT 10`,
        cid ? [cid] : [],
      );

      const currencyRows = await db.query<{ currency: string; current: boolean; n: number; total: number }>(
        `SELECT upper(currency) AS currency, (created_at >= $3) AS current, count(*)::int AS n, coalesce(sum(amount), 0)::float8 AS total
         FROM conversions WHERE created_at >= $1 AND created_at < $2 ${cid ? 'AND campaign_id = $4' : ''} GROUP BY 1, 2`,
        cid ? [prevStart, end, start, cid] : [prevStart, end, start],
      );
      const currencies = new Map<string, { currency: string; revenue: number; conversions: number; previousRevenue: number }>();
      for (const r of currencyRows) {
        const row = currencies.get(r.currency) ?? { currency: r.currency, revenue: 0, conversions: 0, previousRevenue: 0 };
        if (r.current) {
          row.revenue += r.total;
          row.conversions += r.n;
        } else {
          row.previousRevenue += r.total;
        }
        currencies.set(r.currency, row);
      }
      const revenueByCurrency = [...currencies.values()]
        .filter((r) => r.conversions > 0 || r.previousRevenue > 0)
        .sort((a, b) => b.revenue - a.revenue || b.conversions - a.conversions || a.currency.localeCompare(b.currency));

      return {
        days,
        totals,
        revenueByCurrency,
        previous: { views: pv.n, clicks: pc.n, leads: pl.n, conversions: pconv.n, revenue: pconv.total, costUsd: pcost.total },
        series,
        byChannel: [...channels.values()].sort((a, b) => b.clicks + b.leads * 5 - (a.clicks + a.leads * 5)),
        topLinks,
        topPages,
      };
    },
  };

  return { db, kv, secrets, blobs, campaigns, files, tasks, runs, events, memories, help, messages, leads, pages, links, visits, conversions, accounts, usage, metrics };
}
