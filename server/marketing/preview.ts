import type { CryptoBox } from '../crypto/box';

/**
 * Owner previews of landing pages: /p/<slug>?preview=<token>. The token is "<expiry, base36 seconds>.<HMAC>", where
 * the HMAC (the app's keyed hash, its own namespace) covers the page id, its slug and the expiry. So it cannot be
 * forged without the app secret, expires after PREVIEW_TTL_MS, and opens only the page it was made for (a token of
 * another page, or of a deleted page whose slug was reused, does not verify).
 */
export const PREVIEW_TTL_MS = 10 * 60_000;
const NAMESPACE = 'page-preview';
/** Allowance for a clock that moved backwards between minting and checking. */
const SKEW_MS = 60_000;
const TOKEN_RE = /^([0-9a-z]{1,10})\.([A-Za-z0-9_-]{43})$/;

type PageRef = { id: string; slug: string };

const mac = (box: CryptoBox, page: PageRef, expires: number) => box.hmac(`${page.id}\n${page.slug}\n${expires}`, NAMESPACE);

export function createPreviewToken(box: CryptoBox, page: PageRef, now = Date.now()): { token: string; expiresAt: Date } {
  const expires = Math.ceil((now + PREVIEW_TTL_MS) / 1000);
  return { token: `${expires.toString(36)}.${mac(box, page, expires)}`, expiresAt: new Date(expires * 1000) };
}

/** true when `token` was made by createPreviewToken for this very page and has not expired. */
export function verifyPreviewToken(box: CryptoBox, token: unknown, page: PageRef, now = Date.now()): boolean {
  if (typeof token !== 'string' || token.length > 64) return false;
  const m = TOKEN_RE.exec(token);
  if (!m) return false;
  const expires = parseInt(m[1]!, 36);
  if (!Number.isSafeInteger(expires)) return false;
  const expiresMs = expires * 1000;
  if (expiresMs <= now || expiresMs > now + PREVIEW_TTL_MS + SKEW_MS) return false;
  return box.safeEqual(m[2]!, mac(box, page, expires));
}
