import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The root vitest config only collects tests/**, which belongs to the server modules; the dashboard keeps its
// tests next to its code. Run with: npx vitest run --config web/dev/vitest.config.mjs
export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: {
    include: ['web/src/**/*.test.ts', 'web/dev/**/*.test.mjs'],
    environment: 'node',
    testTimeout: 60_000,
    hookTimeout: 120_000,
    pool: 'forks',
    fileParallelism: false,
  },
});
