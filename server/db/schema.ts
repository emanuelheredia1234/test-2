/**
 * Database schema. Append new migrations; never change what a shipped one creates.
 * All ids are app-generated short strings (see newId) except append-only logs, which use serial ids.
 *
 * Every statement must be safe to run when its object already exists (IF NOT EXISTS): some hosts copy the
 * development schema to the production database when the app is published (Replit does), before the app has
 * recorded the migration as applied, and the app must still start.
 */
export interface Migration {
  id: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    id: '001_init',
    sql: `
CREATE TABLE IF NOT EXISTS kv (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Encrypted small secrets (API keys). ciphertext is CryptoBox output.
CREATE TABLE IF NOT EXISTS secrets (
  name text PRIMARY KEY,
  ciphertext text NOT NULL,
  hint text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Opaque binary blobs (e.g. the encrypted browser login state).
CREATE TABLE IF NOT EXISTS blobs (
  key text PRIMARY KEY,
  data bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS campaigns (
  id text PRIMARY KEY,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  source_url text,
  goal text NOT NULL DEFAULT '',
  cta_url text,
  notes text NOT NULL DEFAULT '',
  brief jsonb,
  strategy text NOT NULL DEFAULT '',
  webhook_key text NOT NULL,
  onboarded_at timestamptz,
  last_review_at timestamptz,
  last_learn_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS files (
  id text PRIMARY KEY,
  campaign_id text REFERENCES campaigns(id) ON DELETE CASCADE,
  name text NOT NULL,
  mime text NOT NULL,
  size int NOT NULL,
  kind text NOT NULL DEFAULT 'upload',
  is_public boolean NOT NULL DEFAULT false,
  data bytea NOT NULL,
  text_extract text,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS files_campaign ON files (campaign_id, created_at);

CREATE TABLE IF NOT EXISTS tasks (
  id text PRIMARY KEY,
  campaign_id text NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  kind text NOT NULL DEFAULT 'other',
  status text NOT NULL DEFAULT 'todo',
  priority int NOT NULL DEFAULT 50,
  created_by text NOT NULL DEFAULT 'agent',
  result text,
  blocked_reason text,
  help_request_id text,
  not_before timestamptz,
  attempts int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS tasks_pick ON tasks (campaign_id, status, priority DESC, created_at);

CREATE TABLE IF NOT EXISTS runs (
  id text PRIMARY KEY,
  campaign_id text REFERENCES campaigns(id) ON DELETE CASCADE,
  task_id text,
  kind text NOT NULL,
  status text NOT NULL DEFAULT 'running',
  title text NOT NULL DEFAULT '',
  provider text,
  model text,
  steps int NOT NULL DEFAULT 0,
  input_tokens int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  cost_usd double precision NOT NULL DEFAULT 0,
  summary text,
  error text,
  state jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);
CREATE INDEX IF NOT EXISTS runs_campaign ON runs (campaign_id, started_at DESC);
CREATE INDEX IF NOT EXISTS runs_task ON runs (task_id);

CREATE TABLE IF NOT EXISTS run_steps (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  idx int NOT NULL,
  note text NOT NULL DEFAULT '',
  actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  url text,
  cost_usd double precision NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS run_steps_run ON run_steps (run_id, idx);

CREATE TABLE IF NOT EXISTS events (
  id serial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  type text NOT NULL,
  level text NOT NULL DEFAULT 'info',
  campaign_id text,
  run_id text,
  title text NOT NULL DEFAULT '',
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS events_campaign ON events (campaign_id, id DESC);

CREATE TABLE IF NOT EXISTS memories (
  id text PRIMARY KEY,
  campaign_id text REFERENCES campaigns(id) ON DELETE CASCADE,
  kind text NOT NULL,
  title text NOT NULL,
  content text NOT NULL,
  tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  tags_text text NOT NULL DEFAULT '',
  source text,
  importance int NOT NULL DEFAULT 3,
  uses int NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'active',
  created_by text NOT NULL DEFAULT 'agent',
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', title || ' ' || tags_text || ' ' || content)) STORED
);
CREATE INDEX IF NOT EXISTS memories_tsv ON memories USING GIN (tsv);
CREATE INDEX IF NOT EXISTS memories_kind ON memories (kind, status);

CREATE TABLE IF NOT EXISTS help_requests (
  id text PRIMARY KEY,
  campaign_id text,
  run_id text,
  task_id text,
  kind text NOT NULL,
  title text NOT NULL,
  detail text NOT NULL DEFAULT '',
  url text,
  options jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'open',
  response text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE INDEX IF NOT EXISTS help_status ON help_requests (status, created_at);

CREATE TABLE IF NOT EXISTS messages (
  id text PRIMARY KEY,
  seq serial,
  campaign_id text,
  role text NOT NULL,
  content text NOT NULL,
  seen_by_agent boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_seq ON messages (seq);

CREATE TABLE IF NOT EXISTS leads (
  id text PRIMARY KEY,
  campaign_id text NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  message text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'new',
  value double precision,
  notes text NOT NULL DEFAULT '',
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS leads_campaign ON leads (campaign_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pages (
  id text PRIMARY KEY,
  campaign_id text NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  slug text NOT NULL UNIQUE,
  title text NOT NULL DEFAULT '',
  html text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'draft',
  views int NOT NULL DEFAULT 0,
  submissions int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS links (
  id text PRIMARY KEY,
  campaign_id text NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  code text NOT NULL UNIQUE,
  target_url text NOT NULL,
  label text NOT NULL DEFAULT '',
  channel text NOT NULL DEFAULT '',
  clicks int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Append-only traffic log: kind = 'view' (landing page), 'click' (tracked link).
CREATE TABLE IF NOT EXISTS visits (
  id serial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL,
  ref_id text,
  campaign_id text,
  channel text NOT NULL DEFAULT '',
  referrer text NOT NULL DEFAULT '',
  visitor text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS visits_campaign_ts ON visits (campaign_id, ts);

CREATE TABLE IF NOT EXISTS conversions (
  id text PRIMARY KEY,
  campaign_id text NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  lead_id text,
  amount double precision,
  currency text NOT NULL DEFAULT 'USD',
  source text NOT NULL DEFAULT 'manual',
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversions_campaign ON conversions (campaign_id, created_at);

-- Accounts the agent created or may use. "secret" is the CryptoBox-encrypted password.
CREATE TABLE IF NOT EXISTS accounts (
  id text PRIMARY KEY,
  campaign_id text,
  site text NOT NULL,
  label text NOT NULL DEFAULT '',
  username text NOT NULL DEFAULT '',
  secret text,
  login_url text,
  status text NOT NULL DEFAULT 'active',
  notes text NOT NULL DEFAULT '',
  created_by text NOT NULL DEFAULT 'agent',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Model usage, one row per model call; drives the daily budget.
CREATE TABLE IF NOT EXISTS usage (
  id serial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  run_id text,
  campaign_id text,
  provider text NOT NULL,
  model text NOT NULL,
  role text NOT NULL DEFAULT '',
  input_tokens int NOT NULL DEFAULT 0,
  cached_tokens int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  cost_usd double precision NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS usage_ts ON usage (ts);
`,
  },
  {
    id: '002_help_action',
    sql: `
-- What an approval or spend request allows (HelpAction), so a grant is for one kind of action on one site.
ALTER TABLE help_requests ADD COLUMN IF NOT EXISTS action jsonb;
`,
  },
  {
    id: '003_usage_billing',
    sql: `
-- Who billed a model call: the owner's own key ('keys') or Replit AI Integrations ('replit', Replit credits).
ALTER TABLE usage ADD COLUMN IF NOT EXISTS billing text NOT NULL DEFAULT 'keys';
`,
  },
];
