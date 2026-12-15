import path from 'node:path';
import { mkdirSync } from 'node:fs';
import type { Config } from '../config';
import { createLogger } from '../util/log';
import { MIGRATIONS } from './schema';

const log = createLogger('db');

/**
 * Minimal database handle used by the repositories. Two backends speak the same PostgreSQL dialect:
 *  - "postgres": a real server via DATABASE_URL (Replit's built-in PostgreSQL, Neon, etc.)
 *  - "pglite":   embedded PostgreSQL (WASM) persisted under DATA_DIR, or in memory for tests.
 *
 * Value conventions (identical in both backends): timestamptz → Date, jsonb → parsed value, bytea → Buffer,
 * int/double → number. Never select bigint/numeric without casting (use ::int / ::float8).
 * jsonb parameters must be passed as JSON strings with an explicit ::jsonb cast.
 */
export interface Db {
  readonly kind: 'postgres' | 'pglite';
  /** false when the data lives in memory or on a disk that does not survive a redeploy. */
  readonly durable: boolean;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Run one or more statements without parameters (DDL). */
  exec(sql: string): Promise<void>;
  /** Run `fn` inside a transaction. Inside `fn` use ONLY the handle passed to it. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function normalizeRow<T>(row: Record<string, unknown>): T {
  for (const key of Object.keys(row)) {
    const v = row[key];
    if (v instanceof Uint8Array && !Buffer.isBuffer(v)) row[key] = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  }
  return row as T;
}

// ───────────────────────────────────────────────────────────── PGlite

async function openPglite(dataDir: string | null, durable: boolean): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;

  type Queryable = {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
    exec: (sql: string) => Promise<unknown>;
  };

  const wrap = (q: Queryable, inTx: boolean): Db => ({
    kind: 'pglite',
    durable,
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await q.query(sql, params);
      return (res.rows as Record<string, unknown>[]).map((r) => normalizeRow<T>(r));
    },
    async exec(sql: string) {
      await q.exec(sql);
    },
    async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
      if (inTx) return fn(wrap(q, true));
      return (await pg.transaction(async (t) => fn(wrap(t as unknown as Queryable, true)))) as T;
    },
    async close() {
      if (!inTx) await pg.close();
    },
  });
  return wrap(pg as unknown as Queryable, false);
}

// ───────────────────────────────────────────────────────────── PostgreSQL

/** true for a server on this machine or reached through a unix socket (no TLS needed). */
export function isLocalDatabaseHost(url: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host === '' || host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
    const socketHost = u.searchParams.get('host');
    return Boolean(socketHost && socketHost.startsWith('/'));
  } catch {
    return false;
  }
}

async function openPostgres(url: string): Promise<Db> {
  const pgModule = await import('pg');
  const { Pool, types } = pgModule.default ?? pgModule;
  // int8 (count(*), bigserial) → number; we never store values beyond 2^53.
  types.setTypeParser(20, (v: string) => Number(v));
  // numeric → number
  types.setTypeParser(1700, (v: string) => Number(v));

  // A remote server without an explicit sslmode gets verified TLS. Servers with a self-signed certificate need
  // `?sslmode=no-verify` in DATABASE_URL; `?sslmode=disable` turns TLS off (private networks).
  const local = isLocalDatabaseHost(url);
  const pool = new Pool({
    connectionString: url,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    ...(!local && !/[?&]sslmode=/i.test(url) ? { ssl: { rejectUnauthorized: true } } : {}),
  });
  pool.on('error', (err: Error) => log.warn('idle postgres client error', err.message));

  type Runner = { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };

  const wrap = (runner: Runner, inTx: boolean): Db => ({
    kind: 'postgres',
    durable: true,
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await runner.query(sql, params);
      return res.rows as T[];
    },
    async exec(sql: string) {
      await runner.query(sql);
    },
    async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
      if (inTx) return fn(wrap(runner, true));
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(wrap(client as unknown as Runner, true));
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      if (!inTx) await pool.end();
    },
  });
  return wrap(pool as unknown as Runner, false);
}

// ───────────────────────────────────────────────────────────── open + migrate

export interface OpenDbOptions {
  /** In-memory PGlite (tests). */
  memory?: boolean;
}

export async function openDb(config: Pick<Config, 'databaseUrl' | 'dataDir' | 'isDeployment'>, opts: OpenDbOptions = {}): Promise<Db> {
  let db: Db;
  if (opts.memory) {
    db = await openPglite(null, false);
  } else if (config.databaseUrl) {
    db = await openPostgres(config.databaseUrl);
    log.info('using PostgreSQL (DATABASE_URL)');
  } else {
    const dir = path.join(config.dataDir, 'pglite');
    mkdirSync(dir, { recursive: true });
    // A published Replit deployment has an ephemeral disk: embedded data would vanish on every redeploy.
    db = await openPglite(dir, !config.isDeployment);
    log.info(`using embedded PGlite at ${dir}${config.isDeployment ? ' (NOT durable in a deployment: add a PostgreSQL database)' : ''}`);
  }
  await migrate(db);
  return db;
}

export async function migrate(db: Db): Promise<void> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const applied = new Set((await db.query<{ id: string }>('SELECT id FROM schema_migrations')).map((r) => r.id));
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    await db.tx(async (t) => {
      await t.exec(m.sql);
      await t.query('INSERT INTO schema_migrations (id) VALUES ($1)', [m.id]);
    });
    log.info(`applied migration ${m.id}`);
  }
}
