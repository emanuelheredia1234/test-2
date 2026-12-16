import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../server/db';
import { MIGRATIONS } from '../server/db/schema';
import { createTestBase, type TestBase } from './helpers';

let t: TestBase;

beforeAll(async () => {
  t = await createTestBase();
});

afterAll(async () => {
  await t.close();
});

describe('database migrations', () => {
  it('are recorded once each', async () => {
    const rows = await t.db.query<{ id: string }>('SELECT id FROM schema_migrations ORDER BY id');
    expect(rows.map((r) => r.id)).toEqual(MIGRATIONS.map((m) => m.id).sort());
  });

  it('start cleanly on a database whose schema was copied in by the host before the app recorded anything', async () => {
    // What publishing on Replit can leave behind: every table, index and column exists, but nothing is recorded.
    await t.db.exec('DELETE FROM schema_migrations');
    await expect(migrate(t.db)).resolves.toBeUndefined();
    const rows = await t.db.query<{ id: string }>('SELECT id FROM schema_migrations ORDER BY id');
    expect(rows.map((r) => r.id)).toEqual(MIGRATIONS.map((m) => m.id).sort());
    // The data that was there is untouched and the newest column is usable.
    await t.db.query('SELECT action FROM help_requests LIMIT 1');
  });

  it('use only statements that tolerate an existing object', () => {
    for (const m of MIGRATIONS) {
      const statements = m.sql
        .split('\n')
        .filter((line) => /^(CREATE|ALTER)\b/.test(line))
        .filter((line) => !/IF NOT EXISTS/.test(line));
      expect(statements, `migration ${m.id}`).toEqual([]);
    }
  });
});
