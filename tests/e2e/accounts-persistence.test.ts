import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSRF_HEADER, CSRF_VALUE } from '../../shared/api';
import type { AccountEntry, BrowserStatus, Campaign } from '../../shared/types';
import { labSite, type LabSite } from './fixtures/lab';
import { startSite, type RunningSite } from './fixtures/server';
import { ApiClient, CHROMIUM_AVAILABLE, startE2E, type E2E, type EventCollector, type LiveClient } from './harness';
import { actionsOf, addTask, expectNowhere, expectScriptDone, isReflection, isTask, ownerWithCampaign, QUIET_SETTINGS, runDetail, runsOf, waitSettled } from './owner-loop';

/**
 * The credentials vault and "sign in once, stay signed in": the agent creates a Murmur account with a password the
 * server generates, signs in with fill_credentials, cannot type that password into another site, and stays signed in
 * across a redeploy on a fresh disk (the login state comes back from the encrypted backup in the database). A corrupted
 * backup must not keep the browser from starting.
 */

const EMAIL = 'hello@larkspur.example';
const DISPLAY_NAME = 'Larkspur';

describe.skipIf(!CHROMIUM_AVAILABLE)('credential vault and login persistence', () => {
  let h: E2E;
  let lab: RunningSite<LabSite>;
  let campaign: Campaign;
  let sse: EventCollector;
  let live: LiveClient;
  let accountId = '';

  beforeAll(async () => {
    lab = await startSite(labSite());
    h = await startE2E({ settings: QUIET_SETTINGS });
    campaign = await ownerWithCampaign(h);
    sse = await h.events();
    await h.api.post('/api/agent/enable');
  }, 120_000);

  afterAll(async () => {
    await h?.stop();
    await lab?.close();
  }, 120_000);

  it('signs up with a server-generated password, signs in with fill_credentials, and never types it into another site', async () => {
    const social = h.sites.social;
    /** The same fixture machine under another host name: a different site as far as the vault is concerned. */
    const otherSignin = lab.url('/signin').replace('127.0.0.1', 'localhost');
    const title = 'Join the Murmur community';
    h.llm.steps(isTask(title), [
      { name: 'vault: open sign-up', reply: [{ name: 'navigate', args: { url: social.url('/signup') } }] },
      {
        name: 'vault: store the account, fill the form',
        reply: (v) => [
          { name: 'save_account', args: { site: '127.0.0.1', username: EMAIL, label: 'Murmur', generate_password: true, login_url: social.url('/login') } },
          { name: 'type', args: { index: v.element(/input .*"Display name"/), text: DISPLAY_NAME } },
        ],
      },
      {
        name: 'vault: password into the sign-up form',
        reply: (v) => {
          const saved = v.previousResult('save_account') ?? '';
          expect(saved).toContain('A new strong password was generated and stored');
          accountId = /\[(acc_[a-z0-9]+)\]/.exec(saved)?.[1] ?? '';
          if (!accountId) throw new Error(`no account id in: ${saved}`);
          return [{ name: 'fill_credentials', args: { account_id: accountId, submit: false } }];
        },
      },
      {
        name: 'vault: create the account',
        reply: (v) => {
          expect(v.elementLines().find((e) => e.line.includes('[password field]'))?.line).toContain('filled=true');
          return [{ name: 'click', args: { index: v.element(/button "Create account"/) } }];
        },
      },
      {
        name: 'vault: sign in and submit',
        reply: (v) => {
          expect(v.url).toBe(social.url('/login?created=1'));
          return [{ name: 'fill_credentials', args: { account_id: accountId, submit: true } }];
        },
      },
      {
        name: 'vault: signed in → open another site',
        reply: (v) => {
          expect(v.url).toBe(social.url('/home'));
          expect(v.text).toContain(`Welcome, ${DISPLAY_NAME}`);
          return [{ name: 'navigate', args: { url: otherSignin } }];
        },
      },
      {
        name: 'vault: credentials on the wrong site (automatic fields)',
        reply: (v) => {
          expect(v.url).toBe(otherSignin);
          return [{ name: 'fill_credentials', args: { account_id: accountId, submit: true } }];
        },
      },
      {
        name: 'vault: credentials on the wrong site (explicit password field)',
        reply: (v) => {
          expect(v.previousResult('fill_credentials')).toMatch(/does not belong to 127\.0\.0\.1/);
          const password = v.elementLines().find((e) => e.line.includes('[password field]'));
          expect(password?.line).not.toContain('filled=true');
          return [{ name: 'fill_credentials', args: { account_id: accountId, password_index: password!.index, submit: false } }];
        },
      },
      {
        name: 'vault: finish',
        reply: (v) => {
          expect(v.previousResult('fill_credentials')).toMatch(/does not belong to 127\.0\.0\.1/);
          expect(v.elementLines().find((e) => e.line.includes('[password field]'))?.line).not.toContain('filled=true');
          return [{ name: 'finish', args: { status: 'done', summary: 'Joined Murmur; the vault account works there and nowhere else.' } }];
        },
      },
    ]);
    h.llm.json('vault: reflection', { memories: [] }, { match: isReflection });

    live = await h.live();
    const task = await addTask(h, campaign.id, title, `Create an account on ${social.url('/')} and sign in.`);
    const done = await waitSettled(h, task.id);
    expect(done.status, done.result ?? '').toBe('done');
    const [run] = await runsOf(h, task.id);
    const detail = await runDetail(h, run!.id);
    expect(actionsOf(detail)).toEqual([
      'navigate:true',
      'save_account:true,type:true',
      'fill_credentials:true',
      'click:true',
      'fill_credentials:true',
      'navigate:true',
      'fill_credentials:false',
      'fill_credentials:false',
      'finish:true',
    ]);

    // The vault entry; the password only through the owner's reveal.
    const [account] = await h.api.get<AccountEntry[]>('/api/accounts');
    expect(account).toMatchObject({ id: accountId, site: '127.0.0.1', username: EMAIL, hasPassword: true, loginUrl: social.url('/login') });
    expect(JSON.stringify(account)).not.toMatch(/"password"/);
    const revealed = await h.api.request<{ username: string; password: string }>('POST', `/api/accounts/${accountId}/reveal`);
    expect(revealed.status).toBe(200);
    expect(revealed.headers.get('cache-control')).toContain('no-store');
    const password = revealed.body.password;
    expect(revealed.body.username).toBe(EMAIL);
    expect(password.length).toBeGreaterThanOrEqual(16);

    // The generated password is what the site's sign-up and login handlers received.
    expect(social.site.state.users.get(EMAIL)?.password).toBe(password);
    expect(social.site.state.logins).toEqual([{ email: EMAIL, password, ok: true }]);
    // ...and nothing at all reached the other site.
    expect(lab.site.state.signinPosts).toEqual([]);
    expect(lab.site.state.reports.filter((r) => r.type === 'signin-field')).toEqual([]);

    // Nowhere else: model requests, events (SSE and live), run steps, chat, logs, the database.
    await expectNowhere(h, password, { events: [...sse.events, ...live.events] });

    // Only the signed-in owner can reveal it: no session, no CSRF header or a foreign origin are refused.
    const stranger = new ApiClient(() => h.baseUrl);
    expect((await stranger.request('POST', `/api/accounts/${accountId}/reveal`)).status).toBe(401);
    const url = `${h.baseUrl}/api/accounts/${accountId}/reveal`;
    const noCsrf = await fetch(url, { method: 'POST', headers: { cookie: h.api.cookie!, origin: h.baseUrl } });
    expect(noCsrf.status).toBe(403);
    expect(await noCsrf.text()).not.toContain(password);
    const foreign = await fetch(url, { method: 'POST', headers: { cookie: h.api.cookie!, origin: 'http://evil.example', [CSRF_HEADER]: CSRF_VALUE } });
    expect(foreign.status).toBe(403);
    expect(await foreign.text()).not.toContain(password);
    await live.close();
  }, 240_000);

  it('stays signed in after a redeploy on a fresh disk: the login state comes back from the encrypted backup', async () => {
    const social = h.sites.social;
    const logins = social.site.state.logins.length;
    const backup = await h.deps.repos.blobs.get('browser-state');
    expect(backup).not.toBeNull();
    // The backup is encrypted: neither the Murmur session cookie nor the cookie name is readable in it.
    const [cookie] = [...social.site.state.sessions.keys()];
    expect(backup!.toString('utf8')).not.toContain(cookie!);
    expect(backup!.toString('utf8')).not.toContain('murmur_session');

    await h.restart({ wipeDataDir: true });
    expect(existsSync(path.join(h.dataDir, 'browser-profile'))).toBe(false);

    const title = 'Check the Murmur feed after the redeploy';
    h.llm.steps(isTask(title), [
      { name: 'redeploy: open the feed', reply: [{ name: 'navigate', args: { url: social.url('/home') } }] },
      {
        name: 'redeploy: still signed in',
        reply: (v) => {
          expect(v.url).toBe(social.url('/home'));
          expect(v.text).toContain(`Welcome, ${DISPLAY_NAME}`);
          return [{ name: 'finish', args: { status: 'done', summary: 'Still signed in to Murmur after the redeploy.' } }];
        },
      },
    ]);
    const task = await addTask(h, campaign.id, title);
    const done = await waitSettled(h, task.id);
    expect(done.status, done.result ?? '').toBe('done');
    expect(h.logs.some((l) => /restored the browser login state \([1-9]\d* cookies/.test(l))).toBe(true);
    // No new sign-in happened: the restored session cookie did it.
    expect(social.site.state.logins).toHaveLength(logins);
    expect(existsSync(path.join(h.dataDir, 'browser-profile'))).toBe(true);
  }, 240_000);

  it('a corrupted backup does not keep the browser from starting', async () => {
    const social = h.sites.social;
    // Stop the browser first (it backs up on stop), then damage the stored backup and redeploy on a fresh disk.
    await h.deps.browser.stop();
    await h.deps.repos.blobs.set('browser-state', Buffer.from('v1:this-is-not-a-valid-encrypted-backup', 'utf8'));
    await h.restart({ wipeDataDir: true });

    const title = 'Open Murmur after the broken backup';
    h.llm.steps(isTask(title), [
      { name: 'corrupt: open the feed', reply: [{ name: 'navigate', args: { url: social.url('/home') } }] },
      {
        name: 'corrupt: signed out but working',
        reply: (v) => {
          expect(v.url).toBe(social.url('/login'));
          expect(v.text).toContain('Log in to Murmur');
          return [{ name: 'finish', args: { status: 'done', summary: 'The browser works; Murmur needs a new sign-in.' } }];
        },
      },
    ]);
    const task = await addTask(h, campaign.id, title);
    const done = await waitSettled(h, task.id);
    expect(done.status, done.result ?? '').toBe('done');
    const status = await h.api.get<BrowserStatus>('/api/browser');
    expect(status).toMatchObject({ running: true, lastError: null });
    expect(h.logs.some((l) => l.includes('could not restore the saved browser login state'))).toBe(true);
    // The next backup replaces the damaged one.
    await h.waitFor(async () => {
      const blob = await h.deps.repos.blobs.get('browser-state');
      return blob && !blob.toString('utf8').includes('not-a-valid');
    }, { message: 'a fresh backup' });
    expectScriptDone(h);
  }, 240_000);
});
