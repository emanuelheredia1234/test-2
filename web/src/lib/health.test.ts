import { describe, expect, it } from 'vitest';
import { healthWarnings } from './health';

describe('healthWarnings', () => {
  // The real server's wording (server/http/routes/settings.ts): Home used to add its own note next to it.
  const SERVER_STORAGE =
    'Data is stored on a disk that is wiped when the app is redeployed. Add a PostgreSQL database (DATABASE_URL) to keep campaigns, leads and memory.';

  it('does not repeat the storage warning the server already sent', () => {
    expect(healthWarnings({ warnings: [SERVER_STORAGE], storage: { durable: false } })).toEqual([SERVER_STORAGE]);
  });

  it('adds the storage note when the server sent none, and nothing when storage is durable', () => {
    expect(healthWarnings({ warnings: [], storage: { durable: false } })).toEqual(['Data is stored on a temporary disk and will be lost when the app is redeployed.']);
    expect(healthWarnings({ warnings: ['APP_SECRET is not set'], storage: { durable: true } })).toEqual(['APP_SECRET is not set']);
  });
});
