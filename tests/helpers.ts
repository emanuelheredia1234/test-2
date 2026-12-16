import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { loadConfig, type Config } from '../server/config';
import { createCryptoBox, type CryptoBox } from '../server/crypto/box';
import { openDb, type Db } from '../server/db';
import { createRepos, type Repos } from '../server/db/repos';
import { createEventBus, type EventBus } from '../server/events';
import { createSettingsStore, type SettingsStore } from '../server/settings';

export interface TestBase {
  config: Config;
  db: Db;
  box: CryptoBox;
  repos: Repos;
  bus: EventBus;
  settings: SettingsStore;
  close(): Promise<void>;
}

/**
 * With TEST_DATABASE_URL set (an admin connection string of a real PostgreSQL server), every test base gets its own
 * scratch database on that server instead of the in-memory one, so the suite also runs against the production backend:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres npx vitest run
 */
export async function createScratchDatabase(adminUrl: string): Promise<{ url: string; drop(): Promise<void> }> {
  const pgModule = await import('pg');
  const { Client } = pgModule.default ?? pgModule;
  const name = `rm_test_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    async drop() {
      const client = new Client({ connectionString: adminUrl });
      await client.connect();
      await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
      await client.end();
    },
  };
}

/**
 * Fresh database (in memory unless TEST_DATABASE_URL is set) + repositories + event bus + settings for a test.
 * Usage:  const t = await createTestBase();  ...  await t.close();
 */
export async function createTestBase(overrides: Partial<Config> = {}): Promise<TestBase> {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'rainmaker-test-'));
  const adminUrl = process.env.TEST_DATABASE_URL?.trim();
  const scratch = adminUrl && overrides.databaseUrl === undefined ? await createScratchDatabase(adminUrl) : null;
  const config = loadConfig({
    dataDir,
    databaseUrl: scratch?.url ?? null,
    appSecret: 'test-secret',
    adminPassword: null,
    publicBaseUrl: 'http://localhost:5000',
    agentAutostart: false,
    envKeys: { anthropic: null, openai: null, google: null },
    replitAi: {},
    ...overrides,
  });
  const db = await openDb(config, { memory: !scratch });
  const box = createCryptoBox(config);
  const repos = createRepos(db, box, { publicBaseUrl: () => config.publicBaseUrl ?? 'http://localhost:5000' });
  const bus = createEventBus(repos);
  const settings = createSettingsStore(repos);
  return {
    config,
    db,
    box,
    repos,
    bus,
    settings,
    async close() {
      await db.close();
      await scratch?.drop();
    },
  };
}
