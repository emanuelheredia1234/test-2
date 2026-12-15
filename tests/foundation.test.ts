import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestBase, type TestBase } from './helpers';
import { hashPassword, signSession, verifyPassword, verifySession } from '../server/crypto/password';
import { createCryptoBox, DecryptError } from '../server/crypto/box';
import { assertPublicUrl, isPrivateAddress, normalizeUrl, UnsafeUrlError } from '../server/util/net';
import { extractJson, deepMerge, slugify, hostMatches } from '../server/util/misc';
import { sanitizeSettings, DEFAULT_SETTINGS } from '../server/settings';

let t: TestBase;
beforeAll(async () => {
  t = await createTestBase();
});
afterAll(async () => {
  await t.close();
});

describe('crypto', () => {
  it('round-trips and rejects other keys', () => {
    const enc = t.box.encrypt('sk-secret-value');
    expect(enc.startsWith('v1:')).toBe(true);
    expect(t.box.decryptString(enc)).toBe('sk-secret-value');
    const other = createCryptoBox({ appSecret: 'another', databaseUrl: null, dataDir: t.config.dataDir });
    expect(() => other.decryptString(enc)).toThrow(DecryptError);
    expect(() => t.box.decryptString('garbage')).toThrow(DecryptError);
    // A ciphertext with its tag cut to 4 bytes must not be accepted (GCM would otherwise check only those bytes).
    const [v, iv, tag, data] = enc.split(':');
    const short = `${v}:${iv}:${Buffer.from(tag!, 'base64url').subarray(0, 4).toString('base64url')}:${data}`;
    expect(() => t.box.decryptString(short)).toThrow(DecryptError);
  });
  it('hashes passwords and signs sessions', async () => {
    const h = await hashPassword('correct horse');
    expect(await verifyPassword('correct horse', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
    const tok = signSession(t.box, { exp: Math.floor(Date.now() / 1000) + 60, gen: 1 });
    expect(verifySession(t.box, tok, 1)).not.toBeNull();
    expect(verifySession(t.box, tok, 2)).toBeNull();
    expect(verifySession(t.box, tok + 'x', 1)).toBeNull();
    expect(verifySession(t.box, signSession(t.box, { exp: 1, gen: 1 }), 1)).toBeNull();
  });
});

describe('util', () => {
  it('extracts JSON from messy model output', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('Sure!\n```json\n{"a":[1,2]}\n```')).toEqual({ a: [1, 2] });
    expect(extractJson('here: {"a":"}"} trailing')).toEqual({ a: '}' });
    expect(extractJson('nothing')).toBeUndefined();
  });
  it('misc helpers', () => {
    expect(deepMerge({ a: { b: 1, c: 2 }, d: [1] }, { a: { b: 5 }, d: [2, 3] })).toEqual({ a: { b: 5, c: 2 }, d: [2, 3] });
    expect(slugify('Hello, Wörld! 100% off')).toBe('hello-world-100-off');
    expect(hostMatches('m.facebook.com', 'facebook.com')).toBe(true);
    expect(hostMatches('notfacebook.com', 'facebook.com')).toBe(false);
  });
  it('blocks private URLs', async () => {
    expect(isPrivateAddress('10.1.2.3')).toBe(true);
    expect(isPrivateAddress('169.254.169.254')).toBe(true);
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('::1')).toBe(true);
    expect(isPrivateAddress('::ffff:127.0.0.1')).toBe(true);
    await expect(assertPublicUrl('http://127.0.0.1:5000/api')).rejects.toThrow(UnsafeUrlError);
    await expect(assertPublicUrl('file:///etc/passwd')).rejects.toThrow(UnsafeUrlError);
    await expect(assertPublicUrl('http://localhost/x')).rejects.toThrow(UnsafeUrlError);
    await expect(assertPublicUrl('https://evil.example.com/', { blockedDomains: ['example.com'] })).rejects.toThrow(UnsafeUrlError);
    expect((await assertPublicUrl('http://localhost:5000/p/x', { allowHosts: ['localhost'] })).pathname).toBe('/p/x');
    expect((await assertPublicUrl('https://8.8.8.8/')).hostname).toBe('8.8.8.8');
    expect(normalizeUrl('example.com/pricing')).toBe('https://example.com/pricing');
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
  });
  it('sanitizes settings', () => {
    const s = sanitizeSettings({ autonomy: 'nope', dailyBudgetUsd: -5, models: { agent: { provider: 'google', model: 'gemini-x' }, fast: { provider: 'bad', model: 'x' } }, blockedDomains: ['https://Foo.com/path', 3] });
    expect(s.autonomy).toBe(DEFAULT_SETTINGS.autonomy);
    expect(s.dailyBudgetUsd).toBe(0);
    expect(s.models).toEqual({ agent: { provider: 'google', model: 'gemini-x' } });
    expect(s.blockedDomains).toEqual(['foo.com']);
  });
});

describe('repos', () => {
  it('kv, secrets, blobs', async () => {
    await t.repos.kv.set('k', { a: 1, list: [1, 2] });
    expect(await t.repos.kv.get('k')).toEqual({ a: 1, list: [1, 2] });
    await t.repos.secrets.set('anthropic', 'sk-ant-1234567890');
    expect(await t.repos.secrets.get('anthropic')).toBe('sk-ant-1234567890');
    expect((await t.repos.secrets.info('anthropic'))?.hint).toBe('7890');
    await t.repos.blobs.set('b', Buffer.from([1, 2, 3]));
    expect([...(await t.repos.blobs.get('b'))!]).toEqual([1, 2, 3]);
    expect(await t.repos.blobs.updatedAt('b')).toMatch(/^\d{4}-/);
  });

  it('settings store', async () => {
    const s = await t.settings.update({ dailyBudgetUsd: 3, business: { email: 'a@b.co' } });
    expect(s.dailyBudgetUsd).toBe(3);
    expect(s.business.email).toBe('a@b.co');
    expect((await t.settings.get()).business.ownerName).toBe('');
  });

  it('campaigns, tasks, runs, steps', async () => {
    const c = await t.repos.campaigns.create({ name: 'Acme', sourceUrl: 'https://acme.test', status: 'active' });
    expect(c.id).toMatch(/^cmp_/);
    expect(c.webhookKey.length).toBeGreaterThan(10);
    const c2 = await t.repos.campaigns.update(c.id, { brief: { name: 'Acme' } as any, strategy: 'go', onboardedAt: new Date() });
    expect(c2?.brief?.name).toBe('Acme');
    expect(c2?.onboardedAt).toMatch(/^\d{4}-/);

    const low = await t.repos.tasks.create({ campaignId: c.id, title: 'low', priority: 10 });
    const high = await t.repos.tasks.create({ campaignId: c.id, title: 'high', priority: 90 });
    const later = await t.repos.tasks.create({ campaignId: c.id, title: 'later', priority: 99, notBefore: new Date(Date.now() + 3600_000) });
    expect((await t.repos.tasks.nextRunnable(c.id))?.id).toBe(high.id);
    expect(await t.repos.tasks.nextScheduled(c.id)).toBe(later.notBefore);
    await t.repos.tasks.update(high.id, { status: 'in_progress', startedAt: new Date() });
    expect((await t.repos.tasks.nextRunnable(c.id))?.id).toBe(low.id);
    expect(await t.repos.tasks.resetInProgress()).toBe(1);
    expect((await t.repos.tasks.counts(c.id)).todo).toBe(3);
    expect((await t.repos.tasks.list({ campaignId: c.id, status: ['todo'] })).length).toBe(3);

    const run = await t.repos.runs.create({ campaignId: c.id, taskId: high.id, kind: 'task', title: 'x' });
    await t.repos.runs.setState(run.id, { plan: 'p' });
    expect(await t.repos.runs.getState(run.id)).toEqual({ plan: 'p' });
    await t.repos.runs.addStep({ runId: run.id, index: 1, note: 'n', actions: [{ tool: 'click', args: { index: 1 }, ok: true, result: 'ok' }], url: 'https://a' });
    const steps = await t.repos.runs.steps(run.id);
    expect(steps[0]?.actions[0]?.tool).toBe('click');
    const upd = await t.repos.runs.update(run.id, { steps: 1, costUsd: 0.5, status: 'completed', endedAt: new Date() });
    expect(upd?.costUsd).toBe(0.5);
    expect(await t.repos.runs.markInterrupted()).toBe(0);
  });

  it('memories search', async () => {
    const c = (await t.repos.campaigns.list())[0]!;
    await t.repos.memories.create({ kind: 'playbook', title: 'Value equation', content: 'Increase dream outcome and perceived likelihood; reduce time delay and effort.', tags: ['Offer', 'pricing'], importance: 5, createdBy: 'seed' });
    await t.repos.memories.create({ campaignId: c.id, kind: 'skill', title: 'Posting to a Facebook Page', content: 'Open the page, click Create post, type, click Post.', tags: ['facebook.com'] });
    await t.repos.memories.create({ campaignId: c.id, kind: 'lesson', title: 'Short hooks win', content: 'Posts with a question hook got more clicks.' });
    const r1 = await t.repos.memories.search({ query: 'how do I make a better offer and pricing', campaignId: c.id });
    expect(r1[0]?.title).toBe('Value equation');
    const r2 = await t.repos.memories.search({ query: 'facebook', campaignId: c.id, kinds: ['skill'] });
    expect(r2.length).toBe(1);
    const r3 = await t.repos.memories.search({ query: 'zz', campaignId: c.id });
    expect(r3.length).toBe(0);
    const all = await t.repos.memories.list({ campaignId: c.id });
    expect(all.length).toBe(3);
    expect(all[0]?.importance).toBe(5);
    await t.repos.memories.touch(all.map((m) => m.id));
    const m = await t.repos.memories.update(all[0]!.id, { tags: ['A', 'b'], status: 'archived' });
    expect(m?.tags).toEqual(['a', 'b']);
    expect((await t.repos.memories.list({ campaignId: c.id })).length).toBe(2);
    expect(await t.repos.memories.count({ createdBy: 'seed' })).toBe(1);
  });

  it('help, messages, events', async () => {
    const h = await t.repos.help.create({ kind: 'login', title: 'Sign in to Facebook', options: ['Done'] });
    expect(await t.repos.help.openCount()).toBe(1);
    expect((await t.repos.help.resolve(h.id, 'Done'))?.status).toBe('resolved');
    expect(await t.repos.help.resolve(h.id, 'again')).toBeNull();
    const m1 = await t.repos.messages.add({ campaignId: null, role: 'owner', content: 'hi' });
    await t.repos.messages.add({ campaignId: null, role: 'agent', content: 'hello' });
    expect((await t.repos.messages.unseenByAgent()).map((m) => m.id)).toEqual([m1.id]);
    await t.repos.messages.markSeen([m1.id]);
    expect((await t.repos.messages.unseenByAgent()).length).toBe(0);
    expect((await t.repos.messages.list({})).map((m) => m.content)).toEqual(['hi', 'hello']);
    const seen: string[] = [];
    const off = t.bus.subscribe((e) => seen.push(e.type));
    const e = await t.bus.emit({ type: 'log', title: 'hello', data: { a: 1 } });
    t.bus.ephemeral('action', { tool: 'click' });
    off();
    expect(e.id).toBeGreaterThan(0);
    expect(seen).toEqual(['log', 'action']);
    expect((await t.repos.events.list({ limit: 5 }))[0]?.title).toBe('hello');
  });

  it('selling: pages, links, leads, conversions, accounts, usage, metrics', async () => {
    const c = (await t.repos.campaigns.list())[0]!;
    const page = await t.repos.pages.create({ campaignId: c.id, slug: 'acme', title: 'Acme', html: '<html></html>', status: 'published' });
    expect(page.url).toBe('http://localhost:5000/p/acme');
    await t.repos.pages.bumpViews(page.id);
    const link = await t.repos.links.create({ campaignId: c.id, targetUrl: 'https://acme.test/buy', channel: 'Facebook', label: 'post 1' });
    expect(link.url).toMatch(/\/r\/[a-z0-9]{7}$/);
    await t.repos.links.bumpClicks(link.id);
    await t.repos.visits.add({ kind: 'click', refId: link.id, campaignId: c.id, channel: 'facebook' });
    await t.repos.visits.add({ kind: 'view', refId: page.id, campaignId: c.id });
    const lead = await t.repos.leads.create({ campaignId: c.id, name: 'Ann', email: 'ann@x.co', source: 'acme', data: { channel: 'facebook' } });
    await t.repos.leads.update(lead.id, { status: 'won', value: 49 });
    await t.repos.conversions.add({ campaignId: c.id, leadId: lead.id, amount: 49 });
    const acc = await t.repos.accounts.create({ site: 'www.Facebook.com', username: 'me@x.co', password: 'pw123' });
    expect(acc.site).toBe('facebook.com');
    expect(acc.hasPassword).toBe(true);
    expect(await t.repos.accounts.getSecret(acc.id)).toEqual({ username: 'me@x.co', password: 'pw123' });
    expect((await t.repos.accounts.list({ site: 'facebook.com' })).length).toBe(1);
    await t.repos.usage.add({ provider: 'google', model: 'm', inputTokens: 1000, outputTokens: 100, costUsd: 0.25 });
    expect(await t.repos.usage.spentSince(new Date(Date.now() - 60_000))).toBeCloseTo(0.25);
    const m = await t.repos.metrics.summary({ campaignId: c.id, days: 7 });
    expect(m.series.length).toBe(7);
    expect(m.totals).toMatchObject({ views: 1, clicks: 1, leads: 1, conversions: 1, revenue: 49 });
    expect(m.byChannel[0]).toMatchObject({ channel: 'facebook', clicks: 1, leads: 1 });
    expect(m.topLinks[0]?.clicks).toBe(1);
    const all = await t.repos.metrics.summary({ days: 7 });
    expect(all.totals.costUsd).toBeCloseTo(0.25);
  });

  it('files', async () => {
    const c = (await t.repos.campaigns.list())[0]!;
    const f = await t.repos.files.create({ campaignId: c.id, name: 'a.txt', mime: 'text/plain', data: Buffer.from('hello'), textExtract: 'hello' });
    expect(f.size).toBe(5);
    expect(f.hasText).toBe(true);
    expect((await t.repos.files.getData(f.id))?.toString()).toBe('hello');
    expect((await t.repos.files.list({ campaignId: c.id })).length).toBe(1);
    await t.repos.campaigns.delete(c.id);
    expect(await t.repos.files.get(f.id)).toBeNull();
  });
});
