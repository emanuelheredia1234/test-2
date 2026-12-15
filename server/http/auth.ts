import { randomInt } from 'node:crypto';
import type { Request, Response } from 'express';
import type { AuthState } from '../../shared/types';
import type { Config } from '../config';
import type { CryptoBox } from '../crypto/box';
import { hashPassword, signSession, verifyPassword, verifySession, type SessionPayload } from '../crypto/password';
import type { Repos } from '../db/repos';
import { conflict, tooMany, unauthorized } from '../util/errors';
import type { Logger } from '../util/log';
import { Mutex } from '../util/misc';
import { RateLimiter } from './ratelimit';

const SESSION_COOKIE = 'rm_session';
const SESSION_DAYS = 30;
const SESSION_SECONDS = SESSION_DAYS * 86_400;
/** Re-issue the cookie when less than this much lifetime is left, so active owners stay signed in. */
const RENEW_BELOW_SECONDS = 15 * 86_400;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** kv `auth`. */
interface AuthRecord {
  passwordHash: string | null;
  sessionGen: number;
  /** Keyed fingerprint of the ADMIN_PASSWORD secret the sessions were issued under (null: none was set). */
  secretFingerprint?: string | null;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

export interface AuthService {
  /** Resolves once the stored auth record is loaded (and the setup code logged when one is needed). */
  ready: Promise<void>;
  state(req: Request): Promise<AuthState>;
  /** The valid session of a request (by its Cookie header), or null. */
  session(cookieHeader: string | undefined): Promise<SessionPayload | null>;
  /** Throws 401 unless the request carries a valid session; renews the cookie when it is getting old. */
  requireSession(req: Request, res: Response): Promise<void>;
  setup(req: Request, res: Response, input: { setupCode?: string; password: string }): Promise<AuthState>;
  login(req: Request, res: Response, password: string): Promise<AuthState>;
  logout(req: Request, res: Response): void;
  changePassword(req: Request, res: Response, input: { currentPassword: string; newPassword: string }): Promise<void>;
  /** Called when every session is invalidated (password change): live streams close themselves. */
  onRevoke(fn: () => void): () => void;
}

export function createAuthService(opts: { config: Config; box: CryptoBox; repos: Repos; log: Logger }): AuthService {
  const { config, box, repos, log } = opts;
  const failures = new RateLimiter(15 * 60_000, 10);
  const writes = new Mutex();
  const revokeListeners = new Set<() => void>();
  let record: AuthRecord = { passwordHash: null, sessionGen: 1 };
  let setupCode: string | null = null;

  const configured = (): boolean => Boolean(config.adminPassword) || Boolean(record.passwordHash);

  const ready = (async () => {
    const stored = await repos.kv.get<Partial<AuthRecord>>('auth');
    record = {
      passwordHash: typeof stored?.passwordHash === 'string' ? stored.passwordHash : null,
      sessionGen: typeof stored?.sessionGen === 'number' && Number.isFinite(stored.sessionGen) ? stored.sessionGen : 1,
      secretFingerprint: typeof stored?.secretFingerprint === 'string' ? stored.secretFingerprint : null,
    };
    // Changing (or removing) the ADMIN_PASSWORD secret signs out every session issued under the old one.
    const fingerprint = config.adminPassword ? box.hmac(config.adminPassword, 'admin-password-fingerprint') : null;
    if (fingerprint !== record.secretFingerprint) {
      const known = stored?.secretFingerprint !== undefined;
      const next = { ...record, secretFingerprint: fingerprint, sessionGen: known ? record.sessionGen + 1 : record.sessionGen };
      await repos.kv.set('auth', next);
      record = next;
      if (known) log.info('the ADMIN_PASSWORD secret changed; all sessions were signed out');
    }
    if (!configured()) {
      let code = '';
      for (let i = 0; i < 10; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      setupCode = `${code.slice(0, 5)}-${code.slice(5)}`;
      log.info(
        `First-run setup code: ${setupCode}  (enter it in the dashboard to create the admin password, or set the ADMIN_PASSWORD secret instead)`,
      );
    }
  })();
  // Callers await `ready` and see the error; this only keeps an early failure from being "unhandled".
  ready.catch((err: unknown) => log.error('could not load the stored login settings', err));

  const save = async (next: AuthRecord): Promise<void> => {
    await repos.kv.set('auth', next);
    record = next;
  };

  /** Constant-time comparison independent of the inputs' lengths. */
  const sameSecret = (a: string, b: string): boolean => box.safeEqual(box.hmac(a, 'auth-compare'), box.hmac(b, 'auth-compare'));

  const issueCookie = (req: Request, res: Response): void => {
    const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
    res.cookie(SESSION_COOKIE, signSession(box, { exp, gen: record.sessionGen }), {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure,
      path: '/',
      maxAge: SESSION_SECONDS * 1000,
    });
  };

  const clientKey = (req: Request): string => req.ip ?? req.socket.remoteAddress ?? 'unknown';

  /**
   * Counts the attempt before the password is verified (a success clears the count again). Checking first and
   * counting after the asynchronous hash would let a burst of parallel guesses all pass the check.
   */
  const guardAttempts = (req: Request): string => {
    const key = clientKey(req);
    if (failures.exhausted(key) || !failures.hit(key)) {
      throw tooMany(`Too many failed attempts. Try again in ${Math.ceil(failures.retryAfter(key) / 60)} minutes.`);
    }
    return key;
  };

  const checkPassword = async (password: string): Promise<boolean> => {
    if (config.adminPassword) return sameSecret(password, config.adminPassword);
    return record.passwordHash ? verifyPassword(password, record.passwordHash) : false;
  };

  const session = async (cookieHeader: string | undefined): Promise<SessionPayload | null> => {
    await ready;
    if (!configured()) return null;
    return verifySession(box, parseCookies(cookieHeader)[SESSION_COOKIE], record.sessionGen);
  };

  const state = async (req: Request): Promise<AuthState> => {
    await ready;
    return {
      configured: configured(),
      authenticated: (await session(req.headers.cookie)) !== null,
      setupCodeRequired: !configured(),
      appName: config.appName,
    };
  };

  return {
    ready,
    state,
    session,

    async requireSession(req, res) {
      const payload = await session(req.headers.cookie);
      if (!payload) throw unauthorized();
      if (payload.exp - Date.now() / 1000 < RENEW_BELOW_SECONDS) issueCookie(req, res);
    },

    async setup(req, res, input) {
      await ready;
      const key = guardAttempts(req);
      return writes.run(async () => {
        if (configured()) {
          throw conflict(
            config.adminPassword
              ? 'The password is set by the ADMIN_PASSWORD secret; sign in with it.'
              : 'A password already exists; sign in instead.',
          );
        }
        const code = (input.setupCode ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const expected = (setupCode ?? '').replace(/-/g, '');
        if (!expected || !sameSecret(code, expected)) {
          throw unauthorized('That setup code is not right. Copy it from the server log (it is printed once at startup).');
        }
        await save({ ...record, passwordHash: await hashPassword(input.password) });
        setupCode = null;
        failures.reset(key);
        log.info('admin password created');
        issueCookie(req, res);
        return state(req).then((s) => ({ ...s, authenticated: true }));
      });
    },

    async login(req, res, password) {
      await ready;
      const key = guardAttempts(req);
      if (!configured()) throw conflict('No password exists yet: finish the first-run setup.');
      if (!(await checkPassword(password))) {
        throw unauthorized('Wrong password');
      }
      failures.reset(key);
      issueCookie(req, res);
      return { ...(await state(req)), authenticated: true };
    },

    logout(req, res) {
      res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' });
    },

    async changePassword(req, res, input) {
      await ready;
      if (config.adminPassword) {
        throw conflict('The password is set by the ADMIN_PASSWORD secret. Change that secret and restart the app instead.');
      }
      const key = guardAttempts(req);
      await writes.run(async () => {
        if (!(await checkPassword(input.currentPassword))) {
          throw unauthorized('The current password is not right');
        }
        await save({ ...record, passwordHash: await hashPassword(input.newPassword), sessionGen: record.sessionGen + 1 });
      });
      failures.reset(key);
      log.info('admin password changed; all other sessions were signed out');
      for (const fn of revokeListeners) {
        try {
          fn();
        } catch (err) {
          log.warn('session revoke listener failed', err);
        }
      }
      issueCookie(req, res);
    },

    onRevoke(fn) {
      revokeListeners.add(fn);
      return () => revokeListeners.delete(fn);
    },
  };
}
