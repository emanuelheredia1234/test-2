import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createHttpServer, type HttpServer } from '../server/http/app';
import { createTestDeps, type TestDeps } from './fakes';

interface Harness {
  deps: TestDeps;
  http: HttpServer;
  base: string;
  logLines: string[];
}

const harnesses: Harness[] = [];

async function start(configure?: (deps: TestDeps) => void): Promise<Harness> {
  const logLines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logLines.push(args.map(String).join(' '));
  });
  const deps = await createTestDeps();
  configure?.(deps);
  const http = createHttpServer(deps);
  const port = await http.listen(0, '127.0.0.1');
  spy.mockRestore();
  const h = { deps, http, base: `http://127.0.0.1:${port}`, logLines };
  harnesses.push(h);
  return h;
}

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.http.close();
    await h.deps.close();
  }
});

function post(h: Harness, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${h.base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'rainmaker', ...headers },
    body: JSON.stringify(body),
  });
}

function sessionCookie(res: Response): string {
  const raw = res.headers.getSetCookie().find((c) => c.startsWith('rm_session='));
  if (!raw) throw new Error('no session cookie');
  return raw.split(';')[0]!;
}

function setupCode(h: Harness): string {
  const line = h.logLines.find((l) => l.includes('First-run setup code'));
  const code = /setup code: ([A-Z0-9]{5}-[A-Z0-9]{5})/.exec(line ?? '')?.[1];
  if (!code) throw new Error('setup code was not logged');
  return code;
}

describe('first-run setup', () => {
  it('requires the one-time code from the log, then signs in', async () => {
    const h = await start();
    const code = setupCode(h);
    expect(h.logLines.filter((l) => l.includes('First-run setup code'))).toHaveLength(1);

    const state = await (await fetch(`${h.base}/api/auth/state`)).json();
    expect(state).toEqual({ configured: false, authenticated: false, setupCodeRequired: true, appName: 'Rainmaker' });

    const wrong = await post(h, '/api/auth/setup', { setupCode: 'AAAAA-BBBBB', password: 'long enough password' });
    expect(wrong.status).toBe(401);
    expect((await wrong.json()).code).toBe('unauthorized');

    const short = await post(h, '/api/auth/setup', { setupCode: code, password: 'short' });
    expect(short.status).toBe(400);
    expect((await short.json()).code).toBe('invalid');

    const ok = await post(h, '/api/auth/setup', { setupCode: code.toLowerCase().replace('-', ' '), password: 'long enough password' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ configured: true, authenticated: true, setupCodeRequired: false });
    const setCookie = ok.headers.getSetCookie().find((c) => c.startsWith('rm_session='))!;
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Max-Age=2592000/);
    expect(setCookie).not.toMatch(/Secure/);

    const cookie = sessionCookie(ok);
    const me = await (await fetch(`${h.base}/api/auth/state`, { headers: { cookie } })).json();
    expect(me.authenticated).toBe(true);
    const settings = await fetch(`${h.base}/api/settings`, { headers: { cookie } });
    expect(settings.status).toBe(200);

    const again = await post(h, '/api/auth/setup', { setupCode: code, password: 'another long password' });
    expect(again.status).toBe(409);
    const stored = await h.deps.repos.kv.get<{ passwordHash: string; sessionGen: number }>('auth');
    expect(stored?.passwordHash).toMatch(/^scrypt\$/);
  });

  it('marks the cookie Secure behind an https proxy', async () => {
    const h = await start();
    const res = await post(h, '/api/auth/setup', { setupCode: setupCode(h), password: 'long enough password' }, { 'x-forwarded-proto': 'https' });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().find((c) => c.startsWith('rm_session='))).toMatch(/Secure/);
  });
});

describe('sessions', () => {
  it('answers 401 without a session and accepts login/logout', async () => {
    const h = await start((d) => {
      d.config.adminPassword = 'admin-password-123';
    });
    expect(h.logLines.some((l) => l.includes('setup code'))).toBe(false);
    expect(await (await fetch(`${h.base}/api/auth/state`)).json()).toMatchObject({ configured: true, authenticated: false, setupCodeRequired: false });

    for (const path of ['/api/state', '/api/campaigns', '/api/settings', '/api/events/stream']) {
      const res = await fetch(`${h.base}${path}`);
      expect(res.status, path).toBe(401);
      expect(await res.json()).toEqual({ error: 'Not signed in', code: 'unauthorized' });
    }
    const forged = await fetch(`${h.base}/api/state`, { headers: { cookie: 'rm_session=eyJleHAiOjF9.abc' } });
    expect(forged.status).toBe(401);

    const bad = await post(h, '/api/auth/login', { password: 'nope' });
    expect(bad.status).toBe(401);
    expect((await bad.json()).error).toBe('Wrong password');

    const good = await post(h, '/api/auth/login', { password: 'admin-password-123' });
    expect(good.status).toBe(200);
    const cookie = sessionCookie(good);
    expect((await fetch(`${h.base}/api/campaigns`, { headers: { cookie } })).status).toBe(200);

    const out = await post(h, '/api/auth/logout', {}, { cookie });
    expect(await out.json()).toEqual({ ok: true });
    expect(out.headers.getSetCookie().find((c) => c.startsWith('rm_session='))).toMatch(/Expires=Thu, 01 Jan 1970/);

    const setup = await post(h, '/api/auth/setup', { password: 'long enough password' });
    expect(setup.status).toBe(409);
    const change = await post(h, '/api/auth/password', { currentPassword: 'admin-password-123', newPassword: 'something new 123' }, { cookie });
    expect(change.status).toBe(409);
  });

  it('rate-limits failed logins per IP', async () => {
    const h = await start((d) => {
      d.config.adminPassword = 'admin-password-123';
    });
    for (let i = 0; i < 10; i++) expect((await post(h, '/api/auth/login', { password: `wrong-${i}` })).status).toBe(401);
    const limited = await post(h, '/api/auth/login', { password: 'admin-password-123' });
    expect(limited.status).toBe(429);
    expect((await limited.json()).code).toBe('rate_limited');
    expect(limited.headers.get('retry-after')).toBeTruthy();
  });

  it('ignores X-Forwarded-For when TRUST_PROXY says clients connect directly', async () => {
    const h = await start((d) => {
      d.config.adminPassword = 'admin-password-123';
      d.config.trustProxy = 0;
    });
    for (let i = 0; i < 10; i++) {
      expect((await post(h, '/api/auth/login', { password: `wrong-${i}` }, { 'x-forwarded-for': `203.0.113.${i}` })).status).toBe(401);
    }
    expect((await post(h, '/api/auth/login', { password: 'x' }, { 'x-forwarded-for': '198.51.100.7' })).status).toBe(429);
  });

  it('counts parallel guesses before the slow password hash finishes', async () => {
    const h = await start();
    expect((await post(h, '/api/auth/setup', { setupCode: setupCode(h), password: 'stored hashed password' })).status).toBe(200);
    const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => post(h, '/api/auth/login', { password: `guess-${i}` })));
    const statuses = burst.map((r) => r.status);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(10);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(30);
    expect((await post(h, '/api/auth/login', { password: 'stored hashed password' })).status).toBe(429);
  });

  it('changing the ADMIN_PASSWORD secret signs out sessions issued under the old one', async () => {
    const h = await start((d) => {
      d.config.adminPassword = 'old-admin-secret-1';
    });
    const cookie = sessionCookie(await post(h, '/api/auth/login', { password: 'old-admin-secret-1' }));
    expect((await fetch(`${h.base}/api/settings`, { headers: { cookie } })).status).toBe(200);

    // Restart with the same secret: the session survives.
    await h.http.close();
    const same = createHttpServer(h.deps);
    let base = `http://127.0.0.1:${await same.listen(0, '127.0.0.1')}`;
    expect((await fetch(`${base}/api/settings`, { headers: { cookie } })).status).toBe(200);
    await same.close();

    // Restart with a new secret, as the error message tells the owner to do: the old cookie is dead.
    h.deps.config.adminPassword = 'new-admin-secret-2';
    h.http = createHttpServer(h.deps);
    base = `http://127.0.0.1:${await h.http.listen(0, '127.0.0.1')}`;
    expect((await fetch(`${base}/api/settings`, { headers: { cookie } })).status).toBe(401);
    const fresh = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'rainmaker' },
      body: JSON.stringify({ password: 'new-admin-secret-2' }),
    });
    expect((await fetch(`${base}/api/settings`, { headers: { cookie: sessionCookie(fresh) } })).status).toBe(200);
  });

  it('a password change signs out every other session', async () => {
    const h = await start();
    const created = await post(h, '/api/auth/setup', { setupCode: setupCode(h), password: 'first password 1' });
    const phone = sessionCookie(created);
    const laptop = sessionCookie(await post(h, '/api/auth/login', { password: 'first password 1' }));
    expect((await fetch(`${h.base}/api/settings`, { headers: { cookie: phone } })).status).toBe(200);

    // Live connections opened with the old session end when it is revoked.
    const stream = await fetch(`${h.base}/api/events/stream`, { headers: { cookie: phone } });
    const streamEnded = stream.text();
    const ws = new WebSocket(`${h.base.replace('http', 'ws')}/ws/live`, { headers: { cookie: phone }, origin: h.base });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const wsClosed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));

    const wrongCurrent = await post(h, '/api/auth/password', { currentPassword: 'nope nope', newPassword: 'second password 2' }, { cookie: laptop });
    expect(wrongCurrent.status).toBe(401);

    const changed = await post(h, '/api/auth/password', { currentPassword: 'first password 1', newPassword: 'second password 2' }, { cookie: laptop });
    expect(changed.status).toBe(200);
    const fresh = sessionCookie(changed);
    expect(await wsClosed).toBe(4001);
    expect(await streamEnded).toContain('retry: 3000');

    expect((await fetch(`${h.base}/api/settings`, { headers: { cookie: phone } })).status).toBe(401);
    expect((await fetch(`${h.base}/api/settings`, { headers: { cookie: laptop } })).status).toBe(401);
    expect((await fetch(`${h.base}/api/settings`, { headers: { cookie: fresh } })).status).toBe(200);
    expect((await post(h, '/api/auth/login', { password: 'first password 1' })).status).toBe(401);
    expect((await post(h, '/api/auth/login', { password: 'second password 2' })).status).toBe(200);
  });
});

describe('CSRF guard', () => {
  it('requires the custom header and a same-origin Origin on state changes', async () => {
    const h = await start((d) => {
      d.config.adminPassword = 'admin-password-123';
    });
    const cookie = sessionCookie(await post(h, '/api/auth/login', { password: 'admin-password-123' }));
    const body = JSON.stringify({ name: 'Widget' });

    const noHeader = await fetch(`${h.base}/api/campaigns`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body });
    expect(noHeader.status).toBe(403);
    expect((await noHeader.json()).code).toBe('forbidden');

    const loginNoHeader = await fetch(`${h.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"admin-password-123"}' });
    expect(loginNoHeader.status).toBe(403);

    const crossOrigin = await post(h, '/api/campaigns', { name: 'Widget' }, { cookie, origin: 'https://evil.example' });
    expect(crossOrigin.status).toBe(403);
    const opaque = await post(h, '/api/campaigns', { name: 'Widget' }, { cookie, origin: 'null' });
    expect(opaque.status).toBe(403);

    const sameOrigin = await post(h, '/api/campaigns', { name: 'Widget' }, { cookie, origin: h.base });
    expect(sameOrigin.status).toBe(200);
    const proxied = await post(h, '/api/campaigns', { name: 'Widget 2' }, { cookie, origin: 'https://sell.example.com', 'x-forwarded-host': 'sell.example.com' });
    expect(proxied.status).toBe(200);

    // Reads need no header.
    expect((await fetch(`${h.base}/api/campaigns`, { headers: { cookie } })).status).toBe(200);
  });
});
