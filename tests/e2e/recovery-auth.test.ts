import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { CSRF_HEADER, CSRF_VALUE } from '../../shared/api';
import type { AgentEvent, AgentStatus, AuthState, BrowserStatus, Campaign, Task } from '../../shared/types';
import { labSite, type LabSite } from './fixtures/lab';
import { startSite, type RunningSite } from './fixtures/server';
import { ApiClient, CHROMIUM_AVAILABLE, startE2E, type E2E } from './harness';
import {
  actionsOf,
  addTask,
  agentStatus,
  expectScriptDone,
  gate,
  isReflection,
  isTask,
  OWNER_PASSWORD,
  ownerWithCampaign,
  QUIET_SETTINGS,
  runDetail,
  runsOf,
  waitSettled,
  waitTask,
} from './owner-loop';

/**
 * Recovery (Chromium killed mid-run, the whole server killed mid-run), the owner's switches (off, on, stop the run,
 * wake) and the edges of authentication (setup, sessions, CSRF, rate limits) on the real stack.
 */

async function countWhere(h: E2E, sql: string): Promise<number> {
  const [row] = await h.deps.db.query<{ n: number }>(sql);
  return row!.n;
}

describe.skipIf(!CHROMIUM_AVAILABLE)('recovery', () => {
  let h: E2E;
  let lab: RunningSite<LabSite>;
  let campaign: Campaign;

  beforeAll(async () => {
    lab = await startSite(labSite());
    h = await startE2E({ settings: QUIET_SETTINGS });
    campaign = await ownerWithCampaign(h);
    await h.api.post('/api/agent/enable');
  }, 120_000);

  afterAll(async () => {
    await h?.stop();
    await lab?.close();
  }, 120_000);

  it('Chromium killed during a run: the run is told about the restart and carries on; the next run works', async () => {
    const title = 'Press the board button despite a browser crash';
    let killed: number | null = null;
    h.llm.steps(isTask(title), [
      { name: 'crash: open the board', reply: [{ name: 'navigate', args: { url: lab.url('/board') } }] },
      {
        name: 'crash: Chromium dies while the model thinks',
        reply: async (v) => {
          killed = h.browserPid();
          if (!killed) throw new Error('no Chromium process found for the agent profile');
          process.kill(killed, 'SIGKILL');
          await h.waitFor(() => !h.deps.browser.status().running, { message: 'the runtime to notice the dead browser' });
          return [{ name: 'click', args: { index: v.element(/button "Hit me"/) } }];
        },
      },
      {
        name: 'crash: told about the restart → reopen',
        reply: (v) => {
          expect(v.text).toContain('The browser had stopped unexpectedly and was restarted');
          return [{ name: 'navigate', args: { url: lab.url('/board') } }];
        },
      },
      { name: 'crash: press the button', reply: (v) => [{ name: 'click', args: { index: v.element(/button "Hit me"/) } }] },
      {
        name: 'crash: finish',
        reply: (v) => {
          expect(v.text).toContain('Clicks: 1');
          return [{ name: 'finish', args: { status: 'done', summary: 'Pressed the button after the browser restarted.' } }];
        },
      },
    ]);
    h.llm.json('crash: reflection', { memories: [] }, { match: isReflection });

    const task = await addTask(h, campaign.id, title);
    const done = await waitSettled(h, task.id);
    expect(done.status, done.result ?? '').toBe('done');
    const [run] = await runsOf(h, task.id);
    const detail = await runDetail(h, run!.id);
    expect(actionsOf(detail)).toEqual(['navigate:true', 'click:false', 'navigate:true', 'click:true', 'finish:true']);
    expect(lab.site.state.reports.filter((r) => r.type === 'click')).toHaveLength(1);
    const pid = h.browserPid();
    expect(pid).not.toBeNull();
    expect(pid).not.toBe(killed);
    expect(await h.api.get<BrowserStatus>('/api/browser')).toMatchObject({ running: true, lastError: null });

    const next = 'A second run after the browser crash';
    h.llm.steps(isTask(next), [
      { name: 'after crash: open', reply: [{ name: 'navigate', args: { url: lab.url('/') } }] },
      {
        name: 'after crash: finish',
        reply: (v) => {
          expect(v.url).toBe(lab.url('/'));
          return [{ name: 'finish', args: { status: 'done', summary: 'Works.' } }];
        },
      },
    ]);
    const second = await addTask(h, campaign.id, next);
    expect((await waitSettled(h, second.id)).status).toBe('done');
  }, 240_000);

  it('the whole server dies mid-run: on boot the interrupted run is closed, its task retried and nothing is left running', async () => {
    const title = 'Survive a server crash';
    const frozen = gate();
    h.llm.steps(isTask(title), [
      { name: 'server crash: open the board', reply: [{ name: 'navigate', args: { url: lab.url('/board') } }] },
      {
        name: 'server crash: the model call during which the server dies',
        reply: () => {
          frozen.open();
          return new Promise(() => undefined);
        },
      },
    ]);
    const task = await addTask(h, campaign.id, title);
    await h.waitFor(() => frozen.opened, { message: 'the run to reach its second step' });
    const [crashedRun] = await runsOf(h, task.id);
    expect(crashedRun!.status).toBe('running');
    expect((await h.api.get<Task[]>('/api/tasks?status=in_progress')).map((t) => t.id)).toEqual([task.id]);

    // The retry, on the rebooted server: it sees the interrupted attempt and works on a fresh browser.
    h.llm.steps(isTask(title), [
      {
        name: 'server crash: retry sees the interrupted attempt',
        reply: (v) => {
          expect(v.stable[0]).toContain('attempt 2');
          expect(v.stable[0]).toMatch(/Earlier attempts[\s\S]*interrupted/);
          return [{ name: 'navigate', args: { url: lab.url('/board') } }];
        },
      },
      {
        name: 'server crash: retry finishes',
        reply: (v) => {
          expect(v.url).toBe(lab.url('/board'));
          return [{ name: 'finish', args: { status: 'done', summary: 'Done on the second attempt.' } }];
        },
      },
    ]);
    await h.crashRestart();

    const done = await waitTask(h, task.id, ['done', 'failed', 'blocked']);
    expect(done).toMatchObject({ status: 'done', attempts: 2 });
    const runs = await runsOf(h, task.id);
    expect(runs).toHaveLength(2);
    const interrupted = runs.find((r) => r.id === crashedRun!.id)!;
    expect(interrupted).toMatchObject({ status: 'interrupted', error: 'The server restarted during this run' });
    expect(interrupted.endedAt).not.toBeNull();
    expect(runs.find((r) => r.id !== crashedRun!.id)).toMatchObject({ status: 'completed' });
    const events = await h.api.get<AgentEvent[]>('/api/events?limit=200');
    expect(events.some((e) => e.title === 'Recovered after a restart: 1 interrupted run(s), 1 task(s) back in the queue')).toBe(true);

    // Nothing is left marked as running.
    expect(await countWhere(h, `SELECT count(*)::int AS n FROM runs WHERE status = 'running'`)).toBe(0);
    expect(await countWhere(h, `SELECT count(*)::int AS n FROM tasks WHERE status = 'in_progress'`)).toBe(0);
    expect((await agentStatus(h)).currentRun).toBeNull();
    expectScriptDone(h);
  }, 240_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("the owner's switches", () => {
  let h: E2E;
  let lab: RunningSite<LabSite>;
  let campaign: Campaign;

  beforeAll(async () => {
    lab = await startSite(labSite());
    h = await startE2E({ settings: QUIET_SETTINGS });
    campaign = await ownerWithCampaign(h);
    await h.api.post('/api/agent/enable');
  }, 120_000);

  afterAll(async () => {
    await h?.stop();
    await lab?.close();
  }, 120_000);

  it('off during a run: the step in flight does nothing, the task returns to the backlog; on again: it is finished', async () => {
    const title = 'Switch me off mid-step';
    const entered = gate();
    const release = gate();
    h.llm.steps(isTask(title), [
      {
        name: 'off: the step in flight',
        reply: async () => {
          entered.open();
          await release.promise;
          return [{ name: 'navigate', args: { url: lab.url('/signin') } }];
        },
      },
    ]);
    const task = await addTask(h, campaign.id, title);
    await h.waitFor(() => entered.opened, { message: 'the first step' });

    const off = await h.api.post<AgentStatus>('/api/agent/disable');
    expect(off.enabled).toBe(false);
    release.open();
    const [run] = await h.waitFor(async () => {
      const runs = await runsOf(h, task.id);
      return runs[0]?.status === 'stopped' ? runs : null;
    }, { message: 'the run to stop' });
    const back = await waitTask(h, task.id, ['todo', 'done', 'failed']);
    expect(back).toMatchObject({ status: 'todo', notBefore: null });
    expect(lab.hits).not.toContain('GET /signin');
    expect(actionsOf(await runDetail(h, run!.id))).toEqual(['navigate:false']);
    const status = await agentStatus(h);
    expect(status).toMatchObject({ enabled: false, phase: 'stopped', currentRun: null });
    expect(await runsOf(h, task.id)).toHaveLength(1);

    h.llm.steps(isTask(title), [
      { name: 'on: open', reply: [{ name: 'navigate', args: { url: lab.url('/') } }] },
      { name: 'on: finish', reply: [{ name: 'finish', args: { status: 'done', summary: 'Finished after the agent was switched on again.' } }] },
    ]);
    expect((await h.api.post<AgentStatus>('/api/agent/enable')).enabled).toBe(true);
    const done = await waitTask(h, task.id, ['done', 'failed', 'blocked']);
    expect(done.status).toBe('done');
    expect((await runsOf(h, task.id)).map((r) => r.status).sort()).toEqual(['completed', 'stopped']);
  }, 240_000);

  it('stop-run ends only the current run; wake ends the idle sleep at once', async () => {
    const title = 'Stop just this run';
    const entered = gate();
    const release = gate();
    h.llm.steps(isTask(title), [
      {
        name: 'stop-run: the step in flight',
        reply: async () => {
          entered.open();
          await release.promise;
          return [{ name: 'navigate', args: { url: lab.url('/stopped-run') } }];
        },
      },
    ]);
    const task = await addTask(h, campaign.id, title);
    await h.waitFor(() => entered.opened, { message: 'the step' });
    expect((await h.api.post<AgentStatus>('/api/agent/stop-run')).enabled).toBe(true);
    release.open();
    const back = await waitTask(h, task.id, ['todo', 'done', 'failed']);
    expect(back.status).toBe('todo');
    expect(Date.parse(back.notBefore ?? '') - Date.now()).toBeGreaterThan(10 * 60_000);
    expect(lab.hits).not.toContain('GET /stopped-run');
    const [run] = await runsOf(h, task.id);
    expect(run!.status).toBe('stopped');
    const resting = await h.waitFor(async () => {
      const s = await agentStatus(h);
      return s.phase === 'idle' ? s : null;
    }, { message: 'the agent to rest' });
    expect(resting.enabled).toBe(true);
    expect(Date.parse(resting.nextWakeAt ?? '')).toBeGreaterThan(Date.now() + 5 * 60_000);

    // Work that appears without telling the supervisor (straight into the database) waits for the next wake...
    const woken = 'Picked up after a wake';
    h.llm.step('wake: finish', [{ name: 'finish', args: { status: 'done', summary: 'Woken up and done.' } }], { match: isTask(woken) });
    const quiet = await h.deps.repos.tasks.create({ campaignId: campaign.id, title: woken, kind: 'other', priority: 50, createdBy: 'owner' });
    const until = Date.now() + 1_500;
    while (Date.now() < until) {
      expect((await waitTask(h, quiet.id, ['todo', 'in_progress', 'done'])).status).toBe('todo');
      await new Promise((r) => setTimeout(r, 300));
    }
    // ...which the owner's wake gives it right away.
    const awake = Date.now();
    await h.api.post<AgentStatus>('/api/agent/wake');
    expect((await waitTask(h, quiet.id, ['done', 'failed', 'blocked'], 30_000)).status).toBe('done');
    expect(Date.now() - awake).toBeLessThan(30_000);
    expectScriptDone(h);
  }, 240_000);
});

/** Every "METHOD /api/..." route listed in the contract comment of shared/api.ts. */
function contractRoutes(): { method: string; path: string }[] {
  const source = readFileSync(new URL('../../shared/api.ts', import.meta.url), 'utf8');
  const routes: { method: string; path: string }[] = [];
  for (const m of source.matchAll(/^\s*\*\s+(GET|POST|PUT|PATCH|DELETE)\s+(\/api\/\S+)/gm)) {
    routes.push({ method: m[1]!, path: m[2]!.split('?')[0]!.replace(/:id\b/g, 'x_nope').replace(/:[a-zA-Z]+/g, 'anthropic') });
  }
  return routes;
}

const PUBLIC_AUTH = new Set(['GET /api/auth/state', 'POST /api/auth/setup', 'POST /api/auth/login', 'POST /api/auth/logout']);

describe.skipIf(!CHROMIUM_AVAILABLE)('authentication edges', () => {
  let h: E2E;

  beforeAll(async () => {
    h = await startE2E({ settings: QUIET_SETTINGS });
  }, 120_000);

  afterAll(async () => {
    await h?.stop();
  }, 120_000);

  it('the setup endpoint works once; afterwards (and after a reboot) it is refused and no new code is printed', async () => {
    const code = h.setupCode();
    expect(await h.setup(OWNER_PASSWORD)).toMatchObject({ configured: true, authenticated: true });
    const again = await h.api.request('POST', '/api/auth/setup', { setupCode: code, password: 'take over the app' });
    expect(again.status).toBe(409);
    const stranger = new ApiClient(() => h.baseUrl);
    expect((await stranger.request('POST', '/api/auth/setup', { setupCode: code, password: 'take over the app' })).status).toBe(409);
    expect(stranger.cookie).toBeNull();

    const codes = h.logs.filter((l) => l.includes('First-run setup code')).length;
    await h.restart();
    // Keep-alive sockets of the stopped server may still sit in the client's pool for a moment.
    await h.waitFor(async () => (await stranger.request('GET', '/api/auth/state')).status === 200, { message: 'the rebooted server' });
    expect(h.logs.filter((l) => l.includes('First-run setup code')).length).toBe(codes);
    expect(await stranger.get<AuthState>('/api/auth/state')).toMatchObject({ configured: true, authenticated: false, setupCodeRequired: false });
    expect((await stranger.request('POST', '/api/auth/setup', { setupCode: code, password: 'take over the app' })).status).toBe(409);
    expect((await stranger.request('POST', '/api/auth/login', { password: 'take over the app' })).status).toBe(401);
    // The owner's session survived the reboot.
    expect((await h.api.request('GET', '/api/state')).status).toBe(200);
  });

  it('every /api route and the event stream refuse requests without a valid session', async () => {
    const routes = contractRoutes().filter((r) => !PUBLIC_AUTH.has(`${r.method} ${r.path}`));
    expect(routes.length).toBeGreaterThan(55);
    const refused: string[] = [];
    for (const cookie of [null, 'rm_session=forged.token', `${h.api.cookie!}x`]) {
      for (const r of routes) {
        const res = await fetch(`${h.baseUrl}${r.path}`, {
          method: r.method,
          headers: {
            ...(cookie ? { cookie } : {}),
            ...(r.method === 'GET' ? {} : { [CSRF_HEADER]: CSRF_VALUE, origin: h.baseUrl, 'content-type': 'application/json' }),
          },
          body: r.method === 'GET' ? undefined : '{}',
        });
        await res.body?.cancel();
        if (res.status !== 401) refused.push(`${cookie ?? 'no cookie'} ${r.method} ${r.path} → ${res.status}`);
      }
    }
    expect(refused).toEqual([]);
  });

  it('state-changing requests without the CSRF header or from a foreign origin are refused and change nothing', async () => {
    const routes = contractRoutes().filter((r) => r.method !== 'GET');
    const wrong: string[] = [];
    for (const r of routes) {
      const variants: Record<string, string>[] = [
        { origin: h.baseUrl },
        { [CSRF_HEADER]: CSRF_VALUE, origin: 'http://evil.example' },
        { [CSRF_HEADER]: 'something-else', origin: h.baseUrl },
        { [CSRF_HEADER]: CSRF_VALUE, origin: 'null' },
      ];
      for (const headers of variants) {
        const res = await fetch(`${h.baseUrl}${r.path}`, {
          method: r.method,
          headers: { cookie: h.api.cookie!, 'content-type': 'application/json', ...headers },
          body: '{}',
        });
        await res.body?.cancel();
        if (res.status !== 403) wrong.push(`${JSON.stringify(headers)} ${r.method} ${r.path} → ${res.status}`);
      }
    }
    expect(wrong).toEqual([]);
    // Nothing happened: the agent is still off, no campaign exists, the owner is still signed in.
    const state = await h.api.get<{ agent: AgentStatus; campaigns: Campaign[] }>('/api/state');
    expect(state.agent.enabled).toBe(false);
    expect(state.campaigns).toEqual([]);
    expect((await h.api.get<{ authenticated: boolean }>('/api/auth/state')).authenticated).toBe(true);
  });

  it('changing the password signs out every other session, including open event streams and live views', async () => {
    const other = new ApiClient(() => h.baseUrl);
    await other.post('/api/auth/login', { password: OWNER_PASSWORD });
    expect((await other.request('GET', '/api/state')).status).toBe(200);

    const stream = await fetch(`${h.baseUrl}/api/events/stream`, { headers: { cookie: other.cookie! } });
    expect(stream.status).toBe(200);
    const streamEnded = (async () => {
      for await (const _chunk of stream.body!) {
        /* drain until the server ends it */
      }
      return true;
    })();
    const ws = new WebSocket(`${h.baseUrl.replace('http', 'ws')}/ws/live`, { headers: { cookie: other.cookie!, origin: h.baseUrl } });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));

    expect((await h.api.request('POST', '/api/auth/password', { currentPassword: 'not it at all', newPassword: 'a brand new password' })).status).toBe(401);
    const NEW = 'a brand new password';
    await h.api.post('/api/auth/password', { currentPassword: OWNER_PASSWORD, newPassword: NEW });

    expect(await closed).toBe(4001);
    expect(await Promise.race([streamEnded, new Promise((r) => setTimeout(() => r(false), 10_000))])).toBe(true);
    expect((await other.request('GET', '/api/state')).status).toBe(401);
    // The session that changed it stays valid (it got a fresh cookie).
    expect((await h.api.request('GET', '/api/state')).status).toBe(200);

    const fresh = new ApiClient(() => h.baseUrl);
    expect((await fresh.request('POST', '/api/auth/login', { password: OWNER_PASSWORD })).status).toBe(401);
    expect((await fresh.request('POST', '/api/auth/login', { password: NEW })).status).toBe(200);
  });

  it('login attempts are rate limited: after 10 failures even the right password is refused for a while', async () => {
    const client = new ApiClient(() => h.baseUrl);
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await client.request('POST', '/api/auth/login', { password: `guess number ${i}` })).status);
    expect(statuses).toEqual(Array(10).fill(401));
    const limited = await client.request<{ code: string }>('POST', '/api/auth/login', { password: 'guess number 11' });
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('rate_limited');
    expect((await client.request('POST', '/api/auth/login', { password: 'a brand new password' })).status).toBe(429);
    expect(client.cookie).toBeNull();
    // Sessions that already exist are not affected.
    expect((await h.api.request('GET', '/api/state')).status).toBe(200);
    expectScriptDone(h);
  });
});

