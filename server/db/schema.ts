/**
 * Database schema. Append new migrations; never edit one that has shipped.
 * All ids are app-generated short strings (see newId) except append-only logs, which use serial ids.
 */
export interface Migration {
  id: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    id: '001_init',
    sql: `
CREATE TABLE kv (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Encrypted small secrets (API keys). ciphertext is CryptoBox output.
CREATE TABLE secrets (
  name text PRIMARY KEY,
  ciphertext text NOT NULL,
  hint text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Opaque binary blobs (e.g. the encrypted browser login state).
CREATE TABLE blobs (
  key text PRIMARY KEY,
  data bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE campaigns (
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

CREATE TABLE files (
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
CREATE INDEX files_campaign ON files (campaign_id, created_at);

CREATE TABLE tasks (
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
CREATE INDEX tasks_pick ON tasks (campaign_id, status, priority DESC, created_at);

CREATE TABLE runs (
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
CREATE INDEX runs_campaign ON runs (campaign_id, started_at DESC);
CREATE INDEX runs_task ON runs (task_id);

CREATE TABLE run_steps (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  idx int NOT NULL,
  note text NOT NULL DEFAULT '',
  actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  url text,
  cost_usd double precision NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX run_steps_run ON run_steps (run_id, idx);

CREATE TABLE events (
  id serial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  type text NOT NULL,
  level text NOT NULL DEFAULT 'info',
  campaign_id text,
  run_id text,
  title text NOT NULL DEFAULT '',
  data jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX events_campaign ON events (campaign_id, id DESC);

CREATE TABLE memories (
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
CREATE INDEX memories_tsv ON memories USING GIN (tsv);
CREATE INDEX memories_kind ON memories (kind, status);

CREATE TABLE help_requests (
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
CREATE INDEX help_status ON help_requests (status, created_at);

CREATE TABLE messages (
  id text PRIMARY KEY,
  seq serial,
  campaign_id text,
  role text NOT NULL,
  content text NOT NULL,
  seen_by_agent boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_seq ON messages (seq);

CREATE TABLE leads (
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
CREATE INDEX leads_campaign ON leads (campaign_id, created_at DESC);

CREATE TABLE pages (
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

CREATE TABLE links (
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
CREATE TABLE visits (
  id serial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL,
  ref_id text,
  campaign_id text,
  channel text NOT NULL DEFAULT '',
  referrer text NOT NULL DEFAULT '',
  visitor text NOT NULL DEFAULT ''
);
CREATE INDEX visits_campaign_ts ON visits (campaign_id, ts);

CREATE TABLE conversions (
  id text PRIMARY KEY,
  campaign_id text NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  lead_id text,
  amount double precision,
  currency text NOT NULL DEFAULT 'USD',
  source text NOT NULL DEFAULT 'manual',
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversions_campaign ON conversions (campaign_id, created_at);

-- Accounts the agent created or may use. "secret" is the CryptoBox-encrypted password.
CREATE TABLE accounts (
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
CREATE TABLE usage (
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
CREATE INDEX usage_ts ON usage (ts);
`,
  },
  {
    id: '002_help_action',
    sql: `
-- What an approval or spend request allows (HelpAction), so a grant is for one kind of action on one site.
ALTER TABLE help_requests ADD COLUMN action jsonb;
`,
  },
];
