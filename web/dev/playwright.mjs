// Loads Playwright for the dev scripts: the `playwright` package when installed, else `playwright-core`.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function loadChromium() {
  for (const name of ['playwright', 'playwright-core']) {
    try {
      return require(name).chromium;
    } catch {
      // try the next package
    }
  }
  throw new Error('Playwright is not installed (neither "playwright" nor "playwright-core" could be loaded).');
}
