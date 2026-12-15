import { Router } from 'express';
import { z } from 'zod';
import type { Memory } from '../../../shared/types';
import { MEMORY_KINDS } from '../../../shared/types';
import { notFound } from '../../util/errors';
import { hostOf, truncate } from '../../util/misc';
import type { HttpContext } from '../context';
import { idParam, idString, oneOf, optionalWebUrl, parseBody, queryEnum, queryInt, queryList, queryString } from '../validate';

const fields = {
  campaignId: idString.nullable().optional(),
  kind: oneOf(MEMORY_KINDS),
  title: z.string().trim().min(1, 'Give it a title').max(200),
  content: z.string().trim().min(1, 'Write the content').max(50_000),
  tags: z.array(z.string().trim().max(40)).max(12).optional(),
  source: z.string().trim().max(500).nullable().optional(),
  importance: z.number().int().min(1).max(5).optional(),
};

const createBody = z.object(fields);
const patchBody = z.object({
  campaignId: fields.campaignId,
  kind: fields.kind.optional(),
  title: fields.title.optional(),
  content: fields.content.optional(),
  tags: fields.tags,
  source: fields.source,
  importance: fields.importance,
  status: z.enum(['active', 'archived']).optional(),
});

const learnBody = z
  .object({
    campaignId: idString,
    url: optionalWebUrl,
    topic: z.string().trim().max(1000).optional(),
  })
  .refine((b) => Boolean(b.url) || Boolean(b.topic), { message: 'Give a URL or a topic to study' });

function isYoutube(url: string): boolean {
  const host = hostOf(url);
  return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com');
}

function learningBrief(url: string | null, topic: string | null): { title: string; description: string } {
  const subject = topic ?? url ?? '';
  const how: string[] = [];
  if (url) {
    how.push(
      isYoutube(url)
        ? `Watch the video ${url} with \`watch_youtube\` (ask for its concrete, actionable advice). If no provider can watch video, open it in the browser and read the transcript or description.`
        : `Read ${url} with \`fetch_url\` (use the browser only if the page needs it).`,
    );
  }
  if (topic) {
    how.push(
      `Study the topic "${topic}": use \`web_search\` to find the strongest sources and \`deep_research\` when it needs several sources weighed against each other.`,
    );
  }
  const description = [
    'The owner asked you to study this to sell better.',
    '',
    ...how.map((line) => `- ${line}`),
    '',
    'Then distil what you learned into 2–6 `playbook` memories with `save_memory`: in your own words, specific and actionable for selling THIS product, each naming its source. Save facts about the product or market as `fact` memories.',
    'Finish with a short summary of the most useful takeaways and how they change the plan.',
  ].join('\n');
  return { title: truncate(`Study: ${subject}`, 160), description };
}

/** /api/memories/*, /api/learn. */
export function memoryRoutes(ctx: HttpContext): Router {
  const { deps } = ctx;
  const router = Router();

  const checkCampaign = async (id: string | null | undefined): Promise<void> => {
    if (id && !(await deps.repos.campaigns.get(id))) throw notFound('Campaign not found');
  };

  const announce = async (memory: Memory, verb: string): Promise<void> => {
    await deps.bus.emit({
      type: 'memory.saved',
      level: 'info',
      campaignId: memory.campaignId,
      title: `You ${verb} ${memory.kind}: ${truncate(memory.title, 120)}`,
      data: { memory: { id: memory.id, kind: memory.kind, title: memory.title } },
    });
  };

  router.get('/memories', async (req, res) => {
    const rawCampaign = queryString(req, 'campaignId', 64);
    const campaignId = rawCampaign === 'global' || rawCampaign === 'null' ? null : rawCampaign;
    const kinds = queryList(req, 'kind', MEMORY_KINDS);
    const status = queryEnum(req, 'status', ['active', 'archived', 'all'] as const) ?? 'active';
    const limit = queryInt(req, 'limit', { min: 1, max: 1000 });
    const q = queryString(req, 'q', 200);
    // Full-text search covers active memories of a campaign (+ global) or of everything; other filters scan.
    if (q && status === 'active' && campaignId !== null) {
      res.json(await deps.repos.memories.search({ query: q, campaignId, kinds, limit }));
      return;
    }
    const all = await deps.repos.memories.list({ campaignId, kinds, status, limit: q ? 1000 : limit });
    if (!q) {
      res.json(all);
      return;
    }
    const needle = q.toLowerCase();
    const hits = all.filter((m) => `${m.title}\n${m.content}\n${m.tags.join(' ')}`.toLowerCase().includes(needle));
    res.json(hits.slice(0, limit ?? 200));
  });

  router.post('/memories', async (req, res) => {
    const body = parseBody(createBody, req.body);
    await checkCampaign(body.campaignId);
    const memory = await deps.repos.memories.create({ ...body, createdBy: 'owner' });
    await announce(memory, 'saved a');
    res.json(memory);
  });

  router.patch('/memories/:id', async (req, res) => {
    const id = idParam(req);
    const body = parseBody(patchBody, req.body);
    await checkCampaign(body.campaignId);
    const memory = await deps.repos.memories.update(id, body);
    if (!memory) throw notFound('Memory not found');
    await announce(memory, memory.status === 'archived' ? 'archived a' : 'updated a');
    res.json(memory);
  });

  router.delete('/memories/:id', async (req, res) => {
    const memory = await deps.repos.memories.get(idParam(req));
    if (!memory) throw notFound('Memory not found');
    await deps.repos.memories.delete(memory.id);
    res.json({ ok: true });
  });

  router.post('/learn', async (req, res) => {
    const body = parseBody(learnBody, req.body);
    await checkCampaign(body.campaignId);
    const { title, description } = learningBrief(body.url ?? null, body.topic || null);
    const task = await deps.repos.tasks.create({
      campaignId: body.campaignId,
      title,
      description,
      kind: 'learning',
      priority: 70,
      createdBy: 'owner',
    });
    await deps.bus.emit({
      type: 'task.updated',
      level: 'info',
      campaignId: task.campaignId,
      title: `You asked the agent to learn: ${truncate(body.topic || body.url || '', 120)}`,
      data: { task },
    });
    deps.supervisor.wake();
    res.json(task);
  });

  return router;
}
