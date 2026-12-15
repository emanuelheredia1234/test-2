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
 * Fresh in-memory database + repositories + event bus + settings for a test.
 * Usage:  const t = await createTestBase();  ...  await t.close();
 */
export async function createTestBase(overrides: Partial<Config> = {}): Promise<TestBase> {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'rainmaker-test-'));
  const config = loadConfig({
    dataDir,
    databaseUrl: null,
    appSecret: 'test-secret',
    adminPassword: null,
    publicBaseUrl: 'http://localhost:5000',
    agentAutostart: false,
    envKeys: { anthropic: null, openai: null, google: null },
    ...overrides,
  });
  const db = await openDb(config, { memory: true });
  const box = createCryptoBox(config);
  const repos = createRepos(db, box, { publicBaseUrl: () => config.publicBaseUrl ?? 'http://localhost:5000' });
  const bus = createEventBus(repos);
  const settings = createSettingsStore(repos);
  return { config, db, box, repos, bus, settings, close: () => db.close() };
}
