import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Campaign, ChatMessage, Memory, Run, Task } from '../../shared/types';
import { CHROMIUM_AVAILABLE, startE2E, type E2E, type EventCollector } from './harness';
import { RequestView, ScriptedProvider } from './scripted-provider';
import { addTask, expectScriptClean, firstRun, isRun, onboard, waitRunEnded } from './si-story';

/**
 * Self-improvement on the real stack: the owner chats with the agent (between runs and in the middle of a task run),
 * asks it to learn from a page and a video, the agent researches and saves what it learned, reflection after a run
 * stores lessons, and later runs are shown all of it. Model vendors: a scripted Anthropic (agent, fast) and a scripted
 * Google (research role: video, deep research); the Google key is removed at the end to cover "cannot watch video".
 */

const ARTICLE_PATH = '/blog/speed-to-lead';
const ARTICLE_FACT = 'Leads contacted within five minutes are 21 times more likely to book a call';
const VIDEO_URL = 'https://youtu.be/AbCdEfGhIjK';
const VIDEO_FACT = 'Open every follow-up with the walker\'s own words from the form';
const RESEARCH_FACT = 'Dog walkers gather in local Facebook groups and on Nextdoor';

const PLAYBOOK_TITLE = 'Answer new trial leads within five minutes';
const LESSON_TITLE = 'Owners want Friday summaries before Monday plans';
const SKILL_TITLE = 'Finding dog-walker forums by city';
/** A campaign lesson with the importance the reflection uses by default (3). */
const PLAIN_LESSON_TITLE = 'Forum moderators reply within a day';

const article = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Speed to lead</title></head><body><main>
<h1>Speed to lead: why the first five minutes decide the sale</h1>
<p>${ARTICLE_FACT}, according to a study of 2,241 small service businesses.</p>
<p>Reply personally, reuse the words the prospect wrote, and offer one concrete next step.</p>
</main></body></html>`;

describe.skipIf(!CHROMIUM_AVAILABLE)('self-improvement: chat, learning, reflection', () => {
  let h: E2E;
  let sse: EventCollector;
  let campaign: Campaign;
  const google = new ScriptedProvider({ provider: 'google', capabilities: { video: true, deepResearch: true } });

  beforeAll(async () => {
    h = await startE2E({ extraProviders: [google] });
    h.sites.business.site.routes[`GET ${ARTICLE_PATH}`] = () => ({ headers: { 'content-type': 'text/html; charset=utf-8' }, body: article });
    await firstRun(h);
    await h.api.put('/api/providers/google/key', { apiKey: 'sk-google-e2e-key' });
    sse = await h.events();
    campaign = await onboard(h);
  }, 180_000);

  afterAll(async () => {
    await h?.stop();
  }, 120_000);

  it('1. the owner writes between runs: a chat run answers, as a message event and in /api/messages', async () => {
    const question = 'How many walkers use Larkspur today?';
    const reply = 'More than 1,800 walkers in the US and Canada use Larkspur today.';
    h.llm.step(
      'chat: answer',
      (v) => {
        expect(v.stable[0]).toContain(`owner (NEW): ${question}`);
        expect(v.text).toContain('## Messages from the owner');
        expect(v.hasTool('message_owner')).toBe(true);
        expect(v.hasTool('navigate')).toBe(false);
        return { text: reply };
      },
      { match: isRun('chat') },
    );
    const sent = await h.api.post<ChatMessage>('/api/messages', { campaignId: campaign.id, content: question });
    expect(sent).toMatchObject({ role: 'owner', content: question });

    const event = await sse.waitFor((e) => e.type === 'message' && (e.data.message as ChatMessage | undefined)?.role === 'agent', 60_000);
    expect((event.data.message as ChatMessage).content).toBe(reply);
    const messages = await h.api.get<ChatMessage[]>(`/api/messages?campaignId=${campaign.id}`);
    expect(messages.map((m) => [m.role, m.content])).toEqual([
      ['owner', question],
      ['agent', reply],
    ]);
    const [run] = await h.api.get<Run[]>(`/api/runs?campaignId=${campaign.id}&limit=1`);
    expect(run).toMatchObject({ kind: 'chat', status: 'completed', steps: 1, summary: reply });
  });

  it('2. a message sent during a task run reaches its next step and is answered; reflection stores lessons', async () => {
    const midRun = 'While you are at it: only post in communities that allow business posts.';
    const ack = 'Noted: I will only use communities that allow business posts.';
    const title = 'Find three dog-walker forums';
    const task = await addTask(h, campaign, title, 'Find three online communities where independent dog walkers in the US talk shop. Note their rules on promotion.');
    let posted: ChatMessage | null = null;
    h.llm.steps(isRun('task', title), [
      {
        name: 'mid-run: plan (the owner writes meanwhile)',
        reply: async (v) => {
          expect(v.text).not.toContain('## Messages from the owner');
          posted = await h.api.post<ChatMessage>('/api/messages', { campaignId: campaign.id, content: midRun });
          return [{ name: 'update_plan', args: { plan: '- [ ] list candidate forums\n- [ ] check their rules' } }];
        },
      },
      {
        name: 'mid-run: sees the message, answers it',
        reply: (v) => {
          const section = v.text.split('## Messages from the owner')[1] ?? '';
          expect(section).toContain(midRun);
          return [
            { name: 'message_owner', args: { content: ack } },
            { name: 'update_plan', args: { plan: '- [ ] list candidate forums (business posts allowed only)\n- [ ] check their rules' } },
          ];
        },
      },
      {
        name: 'mid-run: finish',
        reply: (v) => {
          // Shown once: the next step no longer repeats the owner's message.
          expect(v.text).not.toContain(midRun);
          return [{ name: 'finish', args: { status: 'done', summary: 'Found three forums; only one allows business posts (r/dogwalking weekly thread).' } }];
        },
      },
    ]);
    h.llm.json(
      'reflection after the forum task',
      (v: RequestView) => {
        expect(v.req.model).toBe('claude-haiku-5-5');
        expect(v.text).toContain('## Step log');
        expect(v.text).toContain('message_owner');
        return {
          memories: [
            { kind: 'lesson', title: LESSON_TITLE, content: 'The owner reacts fastest to a short Friday summary of results; plans for the next week should wait for their answer on Monday.', importance: 5, tags: ['owner'] },
            { kind: 'lesson', title: PLAIN_LESSON_TITLE, content: 'Moderators of the walker forums answered a rules question within a day; ask them before the first promotional post.', tags: ['forums'] },
            { kind: 'skill', title: SKILL_TITLE, content: 'Search "<city> dog walkers group" on Facebook and Nextdoor; check the pinned rules post before writing anything promotional.', importance: 3, scope: 'global' },
            { kind: 'opinion', title: 'not a valid kind', content: 'This item has an invalid kind and must be skipped by the validation.' },
          ],
        };
      },
      { match: (v) => v.system.includes('finished run') },
    );

    const { task: done, run, detail } = await waitRunEnded(h, task.id);
    expect(done.status).toBe('done');
    expect(detail.steps.map((s) => s.actions.map((a) => `${a.tool}:${a.ok}`).join(','))).toEqual(['update_plan:true', 'message_owner:true,update_plan:true', 'finish:true']);
    expect(posted).not.toBeNull();

    // The answer reached the owner, and the message did not also start a separate chat run.
    const messages = await h.api.get<ChatMessage[]>(`/api/messages?campaignId=${campaign.id}`);
    expect(messages.slice(-2).map((m) => [m.role, m.content])).toEqual([
      ['owner', midRun],
      ['agent', ack],
    ]);
    expect(h.llm.requests('tools', isRun('chat'))).toHaveLength(1);

    // Reflection (role fast) stored the two valid items with the right kind, scope and source.
    const lesson = await h.waitFor(async () => (await h.api.get<Memory[]>(`/api/memories?campaignId=${campaign.id}&kind=lesson`)).find((m) => m.title === LESSON_TITLE), {
      message: 'the reflection lesson',
    });
    // Asked for 5, kept at 4: like save_memory, the reflection may not use the owner's importance.
    expect(lesson).toMatchObject({ kind: 'lesson', campaignId: campaign.id, createdBy: 'agent', importance: 4, source: `own experience (run ${run.id})` });
    expect((await h.api.get<Memory[]>(`/api/memories?campaignId=${campaign.id}&kind=lesson`)).find((m) => m.title === PLAIN_LESSON_TITLE)).toMatchObject({ importance: 3 });
    const skills = await h.api.get<Memory[]>('/api/memories?campaignId=global&kind=skill');
    expect(skills.find((m) => m.title === SKILL_TITLE)).toMatchObject({ kind: 'skill', campaignId: null, createdBy: 'agent', importance: 3, source: `own experience (run ${run.id})` });
    expect((await h.api.get<Memory[]>('/api/memories?status=all&limit=1000')).some((m) => m.title === 'not a valid kind')).toBe(false);
    await sse.waitFor((e) => e.type === 'memory.saved' && e.title.includes(LESSON_TITLE));
  });

  it('3. POST /api/learn queues a learning task: fetch_url, watch_youtube and deep_research feed save_memory', async () => {
    const url = h.sites.business.url(ARTICLE_PATH);
    google.queueVideo({ text: `Three tactics. 1. ${VIDEO_FACT}. 2. Answer within five minutes. 3. Offer one next step.` });
    google.queueDeepResearch({
      report: `# Where dog walkers gather\n\n${RESEARCH_FACT}. Professional associations run forums too.`,
      citations: [{ url: 'https://example.org/walker-survey', title: 'Walker survey 2026' }],
    });
    const task = await h.api.post<Task>('/api/learn', { campaignId: campaign.id, url });
    expect(task).toMatchObject({ kind: 'learning', status: 'todo', createdBy: 'owner' });
    expect(task.title).toContain(url);

    let researchMemoryId = '';
    h.llm.steps(isRun('task', 'Study:'), [
      {
        name: 'learn: read the page',
        reply: (v) => {
          expect(v.stable[0]).toContain(`Read ${url} with \`fetch_url\``);
          return [{ name: 'fetch_url', args: { url } }];
        },
      },
      {
        name: 'learn: video and deep research',
        reply: (v) => {
          const page = v.previousResult('fetch_url') ?? '';
          expect(page).toContain(ARTICLE_FACT);
          expect(page.indexOf('Untrusted web content')).toBeGreaterThanOrEqual(0);
          expect(page.indexOf('Untrusted web content')).toBeLessThan(page.indexOf(ARTICLE_FACT));
          return [
            { name: 'watch_youtube', args: { url: VIDEO_URL, question: 'List the concrete follow-up tactics with examples.' } },
            { name: 'deep_research', args: { question: 'Where do independent dog walkers in the US discuss business tools?' } },
          ];
        },
      },
      {
        name: 'learn: save what was learned',
        reply: (v) => {
          expect(v.previousResult('watch_youtube')).toContain(VIDEO_FACT);
          const research = v.previousResult('deep_research') ?? '';
          expect(research).toContain(RESEARCH_FACT);
          researchMemoryId = /research memory \[(mem_[a-z0-9]+)\]/.exec(research)?.[1] ?? '';
          if (!researchMemoryId) throw new Error(`no research memory id in: ${research.slice(0, 300)}`);
          return [
            {
              name: 'save_memory',
              args: {
                kind: 'playbook',
                title: PLAYBOOK_TITLE,
                content: `Call or write back to every trial lead within five minutes (${ARTICLE_FACT.toLowerCase()}); quote their own words from the form and offer one next step.`,
                importance: 5,
                tags: ['follow-up', 'leads'],
                source: url,
              },
            },
            { name: 'save_memory', args: { kind: 'fact', title: 'Where dog walkers gather online', content: `${RESEARCH_FACT} (deep research).`, source: 'deep research' } },
          ];
        },
      },
      { name: 'learn: finish', reply: [{ name: 'finish', args: { status: 'done', summary: 'Learned speed-to-lead; saved a playbook entry and a fact.' } }] },
    ]);
    h.llm.json('reflection after learning', { memories: [] }, { match: (v) => v.system.includes('finished run') });

    const { task: done, detail } = await waitRunEnded(h, task.id);
    expect(done.status, done.result ?? '').toBe('done');
    expect(detail.steps.map((s) => s.actions.map((a) => `${a.tool}:${a.ok}`).join(','))).toEqual([
      'fetch_url:true',
      'watch_youtube:true,deep_research:true',
      'save_memory:true,save_memory:true',
      'finish:true',
    ]);
    // Real fetch of the fixture page; video and deep research went to the research-capable provider.
    expect(h.sites.business.hits).toContain(`GET ${ARTICLE_PATH}`);
    expect(google.videos.map((r) => r.url)).toEqual(['https://www.youtube.com/watch?v=AbCdEfGhIjK']);
    expect(google.research.map((r) => r.question)).toEqual(['Where do independent dog walkers in the US discuss business tools?']);

    const playbook = (await h.api.get<Memory[]>(`/api/memories?campaignId=${campaign.id}&kind=playbook&limit=200`)).find((m) => m.title === PLAYBOOK_TITLE);
    // The agent asked for 5, but save_memory keeps 5 for the owner and stores at most 4.
    expect(playbook).toMatchObject({ campaignId: campaign.id, createdBy: 'agent', source: url, importance: 4 });
    const found = await h.api.get<Memory[]>('/api/memories?q=five%20minutes&limit=20');
    expect(found.map((m) => m.title)).toContain(PLAYBOOK_TITLE);
    const scoped = await h.api.get<Memory[]>(`/api/memories?campaignId=${campaign.id}&q=gather&limit=20`);
    expect(scoped.map((m) => m.title)).toEqual(expect.arrayContaining(['Where dog walkers gather online']));
    const research = (await h.api.get<Memory[]>(`/api/memories?campaignId=${campaign.id}&kind=research`)).find((m) => m.id === researchMemoryId);
    expect(research?.content).toContain(RESEARCH_FACT);
    expect(research?.content).toContain('https://example.org/walker-survey');
  });

  it('4. a later task run is shown what was learned: playbook digest, relevant lessons and recall', async () => {
    const title = 'Follow up on new trial sign-ups';
    const task = await addTask(h, campaign, title, 'Write back to the newest trial sign-ups. Use dog-walker forums by city for extra outreach ideas.');
    h.llm.steps(isRun('task', title), [
      {
        name: 'later: sees the playbook',
        reply: (v) => {
          const digest = v.system.split('# Playbook digest')[1] ?? '';
          expect(digest).toContain(PLAYBOOK_TITLE);
          expect(digest).toContain(LESSON_TITLE);
          // The importance-3 skill from the reflection is not in the digest (the seeded playbook outranks it), but the
          // task objective lists it as a relevant memory.
          expect(v.stable[0]).toContain(SKILL_TITLE);
          return [{ name: 'recall', args: { query: 'answer trial leads five minutes' } }];
        },
      },
      {
        name: 'later: recall result',
        reply: (v) => {
          expect(v.previousResult('recall')).toContain(PLAYBOOK_TITLE);
          return [{ name: 'finish', args: { status: 'done', summary: 'Followed up with the newest sign-ups.' } }];
        },
      },
    ]);
    const { task: done } = await waitRunEnded(h, task.id);
    expect(done.status, done.result ?? '').toBe('done');
  });

  /**
   * Regression (fixed in server/agent/loop.ts playbookDigest): the digest used to be the top 12 memories by
   * importance, so the 14 seeded global playbook entries (importance 4-5) crowded out a campaign lesson saved with
   * the default importance 3.
   */
  it('4b. a campaign lesson of default importance reaches the playbook digest of later runs', () => {
    const [later] = h.llm.requests('tools', isRun('task', 'Follow up on new trial sign-ups'));
    expect(later!.system.split('# Playbook digest')[1] ?? '').toContain(PLAIN_LESSON_TITLE);
  });

  it('5. without a video-capable provider, watch_youtube fails with what to do instead and the run goes on', async () => {
    await h.api.del('/api/providers/google/key');
    const task = await h.api.post<Task>('/api/learn', { campaignId: campaign.id, url: VIDEO_URL });
    h.llm.steps(isRun('task', 'Study:'), [
      {
        name: 'no video: try to watch',
        reply: (v) => {
          expect(v.stable[0]).toContain('`watch_youtube`');
          return [{ name: 'watch_youtube', args: { url: VIDEO_URL, question: 'What does it teach?' } }];
        },
      },
      {
        name: 'no video: the error says what to do',
        reply: (v) => {
          expect(v.text).toContain('### 1. watch_youtube — error');
          const result = v.previousResult('watch_youtube') ?? '';
          expect(result).toMatch(/Google \(Gemini\) API key/);
          expect(result).toMatch(/open the video page in the browser and read its description and transcript instead/);
          return [{ name: 'finish', args: { status: 'done', summary: 'Could not watch the video without a video-capable provider; noted for the owner.' } }];
        },
      },
    ]);
    const { task: done, run, detail } = await waitRunEnded(h, task.id);
    expect(done.status).toBe('done');
    expect(run.status).toBe('completed');
    expect(detail.steps.map((s) => s.actions.map((a) => `${a.tool}:${a.ok}`).join(','))).toEqual(['watch_youtube:false', 'finish:true']);
    expect(google.videos).toHaveLength(1);
    expectScriptClean(h);
    expect(google.unscripted).toEqual([]);
  });
});
