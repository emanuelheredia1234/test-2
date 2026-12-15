import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { BrowserContext } from 'playwright-core';
import type { CryptoBox } from '../crypto/box';
import type { Repos } from '../db/repos';
import { isPlainObject } from '../util/misc';

export const STATE_BLOB = 'browser-state';
const MARKER_FILE = '.rainmaker-profile';
const MAX_RESTORE_ORIGINS = 60;

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;
type Cookie = StorageState['cookies'][number];
type OriginState = StorageState['origins'][number];

/** A profile directory without our marker has never been used by this app on this disk (e.g. a fresh deployment). */
export function profileIsFresh(profileDir: string): boolean {
  return !existsSync(path.join(profileDir, MARKER_FILE));
}

export function markProfile(profileDir: string): void {
  writeFileSync(path.join(profileDir, MARKER_FILE), `${new Date().toISOString()}\n`);
}

/** Encrypt the context's cookies + localStorage into the database. Returns the backup time. */
export async function backupState(context: BrowserContext, repos: Pick<Repos, 'blobs'>, box: CryptoBox): Promise<string | null> {
  const state = await context.storageState();
  const payload = box.encrypt(JSON.stringify({ cookies: state.cookies, origins: state.origins }));
  await repos.blobs.set(STATE_BLOB, Buffer.from(payload, 'utf8'));
  return repos.blobs.updatedAt(STATE_BLOB);
}

function validCookie(c: unknown, nowSec: number): c is Cookie {
  if (!isPlainObject(c)) return false;
  const ok =
    typeof c.name === 'string' &&
    typeof c.value === 'string' &&
    typeof c.domain === 'string' &&
    typeof c.path === 'string' &&
    typeof c.expires === 'number' &&
    ['Strict', 'Lax', 'None'].includes(String(c.sameSite));
  return ok && ((c.expires as number) < 0 || (c.expires as number) > nowSec);
}

function validOrigin(o: unknown): o is OriginState {
  return (
    isPlainObject(o) &&
    typeof o.origin === 'string' &&
    /^https?:\/\//.test(o.origin) &&
    Array.isArray(o.localStorage) &&
    o.localStorage.every((e) => isPlainObject(e) && typeof e.name === 'string' && typeof e.value === 'string')
  );
}

/** Read and decrypt the backup; null when there is none. Throws when it cannot be decrypted. */
export async function loadBackup(repos: Pick<Repos, 'blobs'>, box: CryptoBox): Promise<{ cookies: Cookie[]; origins: OriginState[] } | null> {
  const blob = await repos.blobs.get(STATE_BLOB);
  if (!blob) return null;
  const parsed: unknown = JSON.parse(box.decryptString(blob.toString('utf8')));
  if (!isPlainObject(parsed)) return null;
  const nowSec = Date.now() / 1000;
  const cookies = Array.isArray(parsed.cookies) ? parsed.cookies.filter((c): c is Cookie => validCookie(c, nowSec)) : [];
  const origins = Array.isArray(parsed.origins) ? parsed.origins.filter(validOrigin) : [];
  return { cookies, origins };
}

/**
 * Restore a backup into a context: cookies, then localStorage keys that are missing (seeded on a scratch page whose
 * requests are answered locally, so no site is contacted). Returns how much was restored.
 */
export async function restoreState(context: BrowserContext, backup: { cookies: Cookie[]; origins: OriginState[] }): Promise<{ cookies: number; origins: number }> {
  let cookies = 0;
  try {
    await context.addCookies(backup.cookies);
    cookies = backup.cookies.length;
  } catch {
    for (const cookie of backup.cookies) {
      try {
        await context.addCookies([cookie]);
        cookies++;
      } catch {
        /* skip cookies Chromium rejects */
      }
    }
  }
  const origins = backup.origins.filter((o) => o.localStorage.length > 0).slice(0, MAX_RESTORE_ORIGINS);
  let seeded = 0;
  if (origins.length) {
    const page = await context.newPage();
    try {
      await page.route('**/*', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title></title>' }));
      for (const origin of origins) {
        try {
          await page.goto(`${origin.origin}/`, { waitUntil: 'domcontentloaded', timeout: 10_000 });
          await page.evaluate((entries) => {
            for (const e of entries) if (localStorage.getItem(e.name) === null) localStorage.setItem(e.name, e.value);
          }, origin.localStorage);
          seeded++;
        } catch {
          /* best effort per origin */
        }
      }
    } finally {
      await page.close().catch(() => undefined);
    }
  }
  return { cookies, origins: seeded };
}
