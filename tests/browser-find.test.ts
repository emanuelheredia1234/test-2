import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { scanNixStore } from '../server/browser/launch';

const store = mkdtempSync(path.join(os.tmpdir(), 'rm-nix-'));

function fakeExecutable(...segments: string[]): string {
  const file = path.join(store, ...segments);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '#!/bin/sh\n');
  chmodSync(file, 0o755);
  return file;
}

afterAll(() => rmSync(store, { recursive: true, force: true }));

describe('finding Chromium in a Nix store', () => {
  it('returns nothing for a store that does not exist or holds no browser', () => {
    expect(scanNixStore(path.join(store, 'missing'))).toEqual([]);
    mkdirSync(path.join(store, 'abc123-nodejs-22.24.0', 'bin'), { recursive: true });
    expect(scanNixStore(store)).toEqual([]);
  });

  it('prefers the newest wrapped Chromium, then Chrome, then the bare binary', () => {
    const older = fakeExecutable('aaa111-chromium-131.0.6778.204', 'bin', 'chromium');
    const newer = fakeExecutable('bbb222-chromium-143.0.7499.40', 'bin', 'chromium');
    const chrome = fakeExecutable('ccc333-google-chrome-150.0.1.2', 'bin', 'google-chrome-stable');
    const bare = fakeExecutable('ddd444-chromium-unwrapped-160.0.1.1', 'libexec', 'chromium', 'chromium');
    // Look-alikes that must be ignored: a sandbox helper package, a non-executable file, a directory without the binary.
    fakeExecutable('eee555-chromium-143.0.7499.40-sandbox', 'bin', 'chromium');
    mkdirSync(path.join(store, 'fff666-chromium-999.0.0.0', 'bin'), { recursive: true });
    writeFileSync(path.join(store, 'fff666-chromium-999.0.0.0', 'bin', 'chromium'), 'not executable');
    expect(scanNixStore(store)).toEqual([newer, older, chrome, bare]);
  });
});
