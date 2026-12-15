import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { BrowserStatus, Campaign, HelpRequest, Memory, Task } from '../../shared/types';
import { BOARD, labSite, type LabSite } from './fixtures/lab';
import { startSite, type RunningSite } from './fixtures/server';
import type { MurmurPost } from './fixtures/social';
import { CHROMIUM_AVAILABLE, LiveClient, startE2E, type E2E } from './harness';
import {
  actionsOf,
  addTask,
  agentStatus,
  expectNowhere,
  expectScriptDone,
  gate,
  isReflection,
  isTask,
  jpegSize,
  openHelp,
  ownerWithCampaign,
  pointOf,
  QUIET_SETTINGS,
  runDetail,
  runsOf,
  waitSettled,
} from './owner-loop';
import type { RequestView } from './scripted-provider';

/**
 * The owner in the loop over /ws/live: the live view's access rules, JPEG frames and status, taking control of the
 * agent's real Chromium and driving a page with mouse, keyboard, text and wheel input, the agent waiting meanwhile,
 * "sign in once" through a login help request (answered, then declined), and the automatic hand-back.
 */

/** HTTP status of a /ws/live upgrade with these headers (101 when it was accepted). */
function upgradeStatus(baseUrl: string, headers: Record<string, string>): Promise<number> {
  const url = new URL('/ws/live', baseUrl);
  url.protocol = 'ws:';
  const ws = new WebSocket(url, { headers });
  return new Promise((resolve, reject) => {
    ws.once('open', () => {
      ws.terminate();
      resolve(101);
    });
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.once('error', (err) => (/socket hang up|ECONNRESET/.test(String(err)) ? resolve(0) : reject(err)));
  });
}

const reportsOf = (lab: RunningSite<LabSite>, type: string) => lab.site.state.reports.filter((r) => r.type === type);

describe.skipIf(!CHROMIUM_AVAILABLE)('live view and taking control', () => {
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

  it('refuses the live view without a session, with a forged session and from a foreign or missing origin', async () => {
    await expect(LiveClient.open(h.baseUrl, null)).rejects.toThrow(/401/);
    const cookie = h.api.cookie!;
    expect(await upgradeStatus(h.baseUrl, { origin: h.baseUrl })).toBe(401);
    expect(await upgradeStatus(h.baseUrl, { cookie: 'rm_session=forged.value', origin: h.baseUrl })).toBe(401);
    expect(await upgradeStatus(h.baseUrl, { cookie, origin: 'http://evil.example' })).toBe(403);
    expect(await upgradeStatus(h.baseUrl, { cookie, origin: h.baseUrl.replace('localhost', '127.0.0.1') })).toBe(403);
    expect(await upgradeStatus(h.baseUrl, { cookie })).toBe(403);
    expect(await upgradeStatus(h.baseUrl, { cookie, origin: h.baseUrl })).toBe(101);
  });

  it('streams JPEG frames and status; input acts only while the owner holds the browser, and the agent waits', async () => {
    const title = 'Try the lab board';
    const atStep2 = gate<RequestView>();
    const release2 = gate();
    h.llm.steps(isTask(title), [
      { name: 'board: open', reply: [{ name: 'navigate', args: { url: lab.url('/board'), note: 'open the board' } }] },
      {
        name: 'board: click while the owner holds the browser',
        reply: async (v) => {
          atStep2.open(v);
          await release2.promise;
          return [{ name: 'click', args: { index: v.element(/button "Hit me"/), note: 'press the button' } }];
        },
      },
      {
        name: 'board: after the hand-back',
        reply: (v) => {
          expect(v.text).toContain('The owner used the browser; re-read the page.');
          expect(v.text).toContain('Clicks: 1');
          return [{ name: 'finish', args: { status: 'done', summary: 'The owner pressed the button for me.' } }];
        },
      },
    ]);
    h.llm.json('board: reflection', { memories: [] }, { match: isReflection });

    const live = await h.live();
    const task = await addTask(h, campaign.id, title, `Press the button on ${lab.url('/board')}.`);
    await h.waitFor(() => atStep2.opened, { message: () => `step 2 of the board run; calls: ${h.llm.calls.length}, pending: ${h.llm.pending.join(', ')}` });

    // The agent's browser is on the board: status messages say so, frames show it.
    await h.waitFor(() => live.statuses.some((s) => s.running && s.control === 'agent' && s.url === lab.url('/board')), { message: 'a status on the board' });
    live.send({ type: 'refresh' });
    const frame = await live.waitForFrame();
    expect(frame.length).toBeGreaterThan(2_000);
    expect(frame.length).toBeLessThan(1_000_000);
    expect(frame.subarray(-2).toString('hex')).toBe('ffd9');
    const size = jpegSize(frame);
    expect(size.width).toBeGreaterThan(300);
    expect(size.width).toBeLessThanOrEqual(1280);
    expect(size.height).toBeLessThanOrEqual(800);
    expect(size.width / size.height).toBeCloseTo(1280 / 800, 1);

    // While the agent has control, input changes nothing. The control message is applied after them, in order.
    live.send({ type: 'mouse', action: 'click', ...BOARD.button });
    live.send({ type: 'mouse', action: 'click', ...BOARD.field });
    live.send({ type: 'text', text: 'typed while the agent drives' });
    live.send({ type: 'key', action: 'press', key: 'x' });
    live.send({ type: 'wheel', ...BOARD.blank, deltaX: 0, deltaY: 700 });
    live.send({ type: 'control', control: 'human' });
    await h.waitFor(() => live.lastStatus?.control === 'human', { message: 'control to pass to the owner' });
    expect((await h.api.get<BrowserStatus>('/api/browser')).control).toBe('human');

    // The agent's own click (decided before the owner took over) waits for the owner, and is then skipped because
    // the page it was decided on may have changed.
    release2.open();
    const run = await h.waitFor(async () => (await runsOf(h, task.id))[0], { message: 'the run' });
    await h.waitFor(async () => (await agentStatus(h)).phase === 'waiting_human', { message: 'the agent to wait for the owner' });
    expect(live.events.some((e) => e.type === 'agent.status' && (e.data as { phase?: string }).phase === 'waiting_human')).toBe(true);

    // The owner drives the page: click, text, key presses, wheel.
    live.send({ type: 'mouse', action: 'click', ...BOARD.button });
    await h.waitFor(() => reportsOf(lab, 'click').length >= 1, { message: 'the owner click to reach the page' });
    live.send({ type: 'mouse', action: 'click', ...BOARD.field });
    live.send({ type: 'text', text: 'hello from the owner' });
    live.send({ type: 'key', action: 'press', key: '!' });
    live.send({ type: 'key', action: 'press', key: 'Backspace' });
    live.send({ type: 'key', action: 'press', key: 'Enter' });
    await h.waitFor(() => reportsOf(lab, 'key').some((r) => r.value === 'Enter'), { message: 'the Enter key' });
    live.send({ type: 'wheel', ...BOARD.blank, deltaX: 0, deltaY: 600 });
    await h.waitFor(() => reportsOf(lab, 'scroll').some((r) => Number(r.value) > 0), { message: 'the page to scroll' });

    expect(reportsOf(lab, 'click')).toHaveLength(1);
    expect(reportsOf(lab, 'input').map((r) => r.value)).toEqual(['hello from the owner', 'hello from the owner!', 'hello from the owner']);
    expect(reportsOf(lab, 'key').map((r) => r.value)).toEqual(['!', 'Backspace', 'Enter']);
    expect(Number(reportsOf(lab, 'scroll').at(-1)!.value)).toBeGreaterThanOrEqual(500);
    expect(lab.site.state.reports.some((r) => r.value.includes('agent drives') || r.value === 'x')).toBe(false);
    // No model step was taken while the owner held the browser.
    expect(h.llm.requests('tools', isTask(title))).toHaveLength(2);

    // The owner hands back through the API; the agent continues and the login state is backed up.
    const before = (await h.api.get<BrowserStatus>('/api/browser')).stateSavedAt;
    const handedBack = await h.api.post<BrowserStatus>('/api/browser/control', { control: 'agent' });
    expect(handedBack.control).toBe('agent');
    const done = await waitSettled(h, task.id);
    expect(done.status, done.result ?? '').toBe('done');
    const detail = await runDetail(h, run.id);
    expect(actionsOf(detail)).toEqual(['navigate:true', 'click:false', 'finish:true']);
    expect(detail.steps[1]!.actions[0]!.result).toMatch(/owner used the browser while this step waited/);
    expect(reportsOf(lab, 'click')).toHaveLength(1);
    const after = await h.waitFor(async () => (await h.api.get<BrowserStatus>('/api/browser')).stateSavedAt, { message: 'a login-state backup' });
    expect(before === null || Date.parse(after) >= Date.parse(before)).toBe(true);
    const controls = live.statuses.map((s) => s.control);
    expect(controls.indexOf('human')).toBeGreaterThan(-1);
    expect(controls.lastIndexOf('agent')).toBeGreaterThan(controls.indexOf('human'));
    await live.close();
  }, 240_000);

  describe('sign in once', () => {
    const OWNER = { name: 'Larkspur Owner', email: 'owner@larkspur.example', password: 'murmur-owner-pass-7781' };

    it('the agent hits a login wall and asks; the owner signs in over the live view, hands back and answers; the run posts', async () => {
      const social = h.sites.social;
      social.site.state.users.set(OWNER.email, { ...OWNER, createdAt: new Date().toISOString() });
      const title = 'Post the launch note on Murmur';
      let wall: RequestView | null = null;
      h.llm.steps(isTask(title), [
        { name: 'murmur: open the feed', reply: [{ name: 'navigate', args: { url: social.url('/home'), note: 'open my feed' } }] },
        {
          name: 'murmur: login wall → ask the owner',
          reply: (v) => {
            expect(v.url).toBe(social.url('/login'));
            wall = v;
            return [
              {
                name: 'ask_owner',
                args: { kind: 'login', title: 'Sign in to Murmur so I can post', detail: 'Murmur shows a login form. Please sign in once in the live browser, then tell me.' },
              },
            ];
          },
        },
        {
          name: 'murmur: signed in → write the post',
          reply: (v) => {
            expect(v.previousResult('ask_owner')).toContain('The owner answered: "Signed in, go ahead"');
            expect(v.url).toBe(social.url('/home'));
            expect(v.text).toContain(`Welcome, ${OWNER.name}`);
            return [
              { name: 'type', args: { index: v.element(/textarea.*"New post"/), text: 'Larkspur: booking and billing for dog walkers. 14-day free trial.' } },
              { name: 'click', args: { index: v.element(/button "Post"/) } },
            ];
          },
        },
        {
          name: 'murmur: finish',
          reply: (v) => {
            expect(v.text).toContain('Larkspur: booking and billing');
            return [{ name: 'finish', args: { status: 'done', summary: 'Posted the launch note on Murmur with the account the owner signed in to.' } }];
          },
        },
      ]);
      h.llm.json('murmur: reflection', { memories: [] }, { match: isReflection });

      const sse = await h.events();
      const live = await h.live();
      const task = await addTask(h, campaign.id, title, `Post a short launch note on ${social.url('/')}.`);

      // The help request shows up in the API and on the event stream; the run waits in place.
      const [help] = await h.waitFor(async () => {
        const open = await openHelp(h);
        return open.length ? open : null;
      }, { message: 'the login help request' });
      expect(help).toMatchObject({ kind: 'login', status: 'open', taskId: task.id, url: social.url('/login'), title: 'Sign in to Murmur so I can post' });
      const created = await sse.waitFor((e) => e.type === 'help.created');
      expect((created.data.help as HelpRequest).id).toBe(help!.id);
      expect((await agentStatus(h)).openHelp).toBe(1);
      expect((await runsOf(h, task.id))[0]!.status).toBe('running');

      // The owner takes control and signs in with real input.
      live.send({ type: 'control', control: 'human' });
      await h.waitFor(() => live.lastStatus?.control === 'human', { message: 'owner control' });
      const page = wall!;
      live.send({ type: 'mouse', action: 'click', ...pointOf(page, /input type=email/) });
      live.send({ type: 'text', text: OWNER.email });
      live.send({ type: 'mouse', action: 'click', ...pointOf(page, /\[password field\]|type=password/) });
      live.send({ type: 'text', text: OWNER.password });
      live.send({ type: 'key', action: 'press', key: 'Enter' });
      await h.waitFor(() => [...social.site.state.sessions.values()].includes(OWNER.email), { message: 'the owner to be signed in on Murmur' });
      await h.waitFor(() => live.lastStatus?.url === social.url('/home'), { message: 'the feed after signing in' });
      expect(h.llm.requests('tools', isTask(title))).toHaveLength(2);

      // Hand back, then answer the request: the run continues in the signed-in session.
      live.send({ type: 'control', control: 'agent' });
      await h.waitFor(() => live.lastStatus?.control === 'agent', { message: 'control back to the agent' });
      const resolved = await h.api.post<HelpRequest>(`/api/help/${help!.id}/resolve`, { response: 'Signed in, go ahead' });
      expect(resolved).toMatchObject({ status: 'resolved', response: 'Signed in, go ahead' });
      await sse.waitFor((e) => e.type === 'help.resolved' && (e.data.help as HelpRequest).id === help!.id);

      const done = await waitSettled(h, task.id);
      expect(done.status, done.result ?? '').toBe('done');
      const posts = (await (await fetch(social.url('/api/posts'))).json()) as MurmurPost[];
      expect(posts.map((p) => [p.email, p.body])).toEqual([[OWNER.email, 'Larkspur: booking and billing for dog walkers. 14-day free trial.']]);
      const [run] = await runsOf(h, task.id);
      expect(actionsOf(await runDetail(h, run!.id))).toEqual(['navigate:true', 'ask_owner:true', 'type:true,click:true', 'finish:true']);
      expect(await openHelp(h)).toEqual([]);

      // What the owner typed into the live browser stays out of every record.
      await expectNowhere(h, OWNER.password, { events: [...sse.events, ...live.events] });
      await live.close();
    }, 240_000);

    it('variant: the owner dismisses the request; the agent stops asking and the task is cancelled', async () => {
      const social = h.sites.social;
      const cleared = await h.api.post<BrowserStatus>('/api/browser/clear');
      expect(cleared.running).toBe(true);
      const title = 'Post a follow-up on Murmur';
      h.llm.steps(isTask(title), [
        { name: 'follow-up: open the feed', reply: [{ name: 'navigate', args: { url: social.url('/home') } }] },
        {
          name: 'follow-up: login wall → ask the owner',
          reply: (v) => {
            expect(v.url).toBe(social.url('/login'));
            return [{ name: 'ask_owner', args: { kind: 'login', title: 'Sign in to Murmur again', detail: 'The browser was signed out of Murmur.' } }];
          },
        },
        {
          name: 'follow-up: declined → give up',
          reply: (v) => {
            expect(v.previousResult('ask_owner')).toContain('The owner declined this request');
            return [{ name: 'finish', args: { status: 'failed', summary: 'The owner declined to sign in to Murmur, so I could not post.' } }];
          },
        },
      ]);
      h.llm.json('follow-up: reflection', { memories: [] }, { match: isReflection });

      const sse = await h.events();
      const task = await addTask(h, campaign.id, title, 'Post a follow-up note.');
      const [help] = await h.waitFor(async () => {
        const open = await openHelp(h);
        return open.length ? open : null;
      }, { message: 'the second login help request' });
      expect(help).toMatchObject({ kind: 'login', taskId: task.id, title: 'Sign in to Murmur again' });

      const dismissed = await h.api.post<HelpRequest>(`/api/help/${help!.id}/dismiss`);
      expect(dismissed.status).toBe('dismissed');
      await sse.waitFor((e) => e.type === 'help.resolved' && (e.data.help as HelpRequest).status === 'dismissed');

      const ended = await waitSettled(h, task.id);
      expect(ended.status, `${ended.status}: ${ended.result ?? ''}`).toBe('cancelled');
      expect(ended.result).toContain('The owner declined');
      const [run] = await runsOf(h, task.id);
      expect(run!.status).toBe('failed');
      const facts = await h.api.get<Memory[]>(`/api/memories?campaignId=${campaign.id}&kind=fact&limit=50`);
      expect(facts.some((m) => m.title === 'Owner declined: Sign in to Murmur again')).toBe(true);
      expect(social.site.state.posts.filter((p) => p.body.includes('follow-up'))).toEqual([]);
      expect(await openHelp(h)).toEqual([]);
      const tasks = await h.api.get<Task[]>(`/api/tasks?campaignId=${campaign.id}&status=todo,in_progress`);
      expect(tasks.map((t) => t.title)).toEqual(['Parked: answer replies next week']);
      expectScriptDone(h);
    }, 240_000);
  });
});

describe.skipIf(!CHROMIUM_AVAILABLE)('automatic hand-back when the owner leaves the browser', () => {
  const IDLE_MS = 4_000;
  let h: E2E;
  let lab: RunningSite<LabSite>;
  let campaign: Campaign;

  beforeAll(async () => {
    lab = await startSite(labSite());
    h = await startE2E({ settings: QUIET_SETTINGS, browserControl: { idleReleaseMs: IDLE_MS, checkMs: 200 } });
    campaign = await ownerWithCampaign(h);
    await h.api.post('/api/agent/enable');
  }, 120_000);

  afterAll(async () => {
    await h?.stop();
    await lab?.close();
  }, 120_000);

  it('keeps the hold while the owner watches, hands back after the idle window once nobody does, and the agent continues', async () => {
    const title = 'Open the board and wait for the owner';
    const atStep2 = gate();
    const release2 = gate();
    h.llm.steps(isTask(title), [
      { name: 'idle: open', reply: [{ name: 'navigate', args: { url: lab.url('/board') } }] },
      {
        name: 'idle: refused while held',
        reply: async () => {
          atStep2.open();
          await release2.promise;
          return [{ name: 'scroll', args: { direction: 'down' } }];
        },
      },
      {
        name: 'idle: continues after the automatic hand-back',
        reply: (v) => {
          expect(v.text).toContain('The owner used the browser; re-read the page.');
          return [{ name: 'finish', args: { status: 'done', summary: 'Continued after the owner left.' } }];
        },
      },
    ]);
    h.llm.json('idle: reflection', { memories: [] }, { match: isReflection });

    const live = await h.live();
    const task = await addTask(h, campaign.id, title);
    await atStep2.promise;
    expect((await h.api.post<BrowserStatus>('/api/browser/control', { control: 'human' })).control).toBe('human');
    release2.open();
    await h.waitFor(async () => (await agentStatus(h)).phase === 'waiting_human', { message: 'the agent to wait' });

    // Watching keeps the hold: well past the idle window, the owner still has the browser.
    const heldUntil = Date.now() + IDLE_MS * 2;
    while (Date.now() < heldUntil) {
      expect((await h.api.get<BrowserStatus>('/api/browser')).control).toBe('human');
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(h.llm.requests('tools', isTask(title))).toHaveLength(2);

    // Nobody watches and nobody types: after the idle window the agent gets the browser back by itself.
    const left = Date.now();
    await live.close();
    await h.waitFor(async () => (await h.api.get<BrowserStatus>('/api/browser')).control === 'agent', { timeout: IDLE_MS * 5, message: 'the automatic hand-back' });
    expect(Date.now() - left).toBeGreaterThanOrEqual(IDLE_MS - 500);
    expect(h.logs.some((l) => l.includes('handing control back to the agent'))).toBe(true);

    const done = await waitSettled(h, task.id);
    expect(done.status, done.result ?? '').toBe('done');
    const [run] = await runsOf(h, task.id);
    expect(actionsOf(await runDetail(h, run!.id))).toEqual(['navigate:true', 'scroll:false', 'finish:true']);
    expectScriptDone(h);
  }, 240_000);
});

