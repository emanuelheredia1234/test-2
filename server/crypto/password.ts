import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import type { CryptoBox } from './box';

const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 32;

function scrypt(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password.normalize('NFKC'), salt, KEYLEN, { N, r: R, p: P }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** Returns "scrypt$<N>$<r>$<p>$<salt b64url>$<hash b64url>". */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[4]!, 'base64url');
    const expected = Buffer.from(parts[5]!, 'base64url');
    const actual = await scrypt(password, salt);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export interface SessionPayload {
  /** Expiry, epoch seconds. */
  exp: number;
  /** Session generation; bumping the stored generation signs everyone out. */
  gen: number;
}

/** Stateless signed session token: base64url(JSON payload) + "." + HMAC. */
export function signSession(box: CryptoBox, payload: SessionPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${box.hmac(body, 'session')}`;
}

export function verifySession(box: CryptoBox, token: string | undefined | null, currentGen: number): SessionPayload | null {
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  if (!box.safeEqual(mac, box.hmac(body, 'session'))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SessionPayload;
    if (typeof payload.exp !== 'number' || typeof payload.gen !== 'number') return null;
    if (payload.exp * 1000 < Date.now()) return null;
    if (payload.gen !== currentGen) return null;
    return payload;
  } catch {
    return null;
  }
}
