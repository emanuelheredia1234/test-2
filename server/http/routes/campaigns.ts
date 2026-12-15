import { Router, type RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { Campaign, FileMeta } from '../../../shared/types';
import { badRequest, notFound } from '../../util/errors';
import type { HttpContext } from '../context';
import { idParam, optionalWebUrl, parseBody } from '../validate';

const MAX_FILES = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024;

const status = z.enum(['draft', 'active', 'paused', 'archived']);
const name = z.string().trim().min(1, 'Give the campaign a name').max(200);

const createBody = z.object({
  name,
  sourceUrl: optionalWebUrl,
  goal: z.string().max(2000).optional(),
  ctaUrl: optionalWebUrl,
  notes: z.string().max(20_000).optional(),
  status: status.optional(),
});

const str = (max: number) => z.string().max(max).default('');
const list = (maxItems = 40, maxLen = 1000) => z.array(z.string().max(maxLen)).max(maxItems).default([]);

const briefSchema = z.object({
  name: str(200),
  oneLiner: str(500),
  description: str(8000),
  category: str(200),
  audience: list(),
  painPoints: list(),
  benefits: list(),
  features: list(),
  pricing: str(3000),
  offer: str(3000),
  proof: list(),
  objections: z.array(z.object({ objection: z.string().max(1000), answer: z.string().max(3000) })).max(40).default([]),
  differentiators: list(),
  tone: str(1000),
  keywords: list(60, 100),
  constraints: list(),
  unknowns: list(),
});

const patchBody = z.object({
  name: name.optional(),
  sourceUrl: optionalWebUrl,
  goal: z.string().max(2000).optional(),
  ctaUrl: optionalWebUrl,
  notes: z.string().max(20_000).optional(),
  status: status.optional(),
  strategy: z.string().max(100_000).optional(),
  brief: briefSchema.nullable().optional(),
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: MAX_FILES, fileSize: MAX_FILE_BYTES, fields: 10, parts: MAX_FILES + 10 },
  // Browsers send UTF-8 file names without declaring a charset.
  defParamCharset: 'utf8',
}).array('files', MAX_FILES);

/** /api/campaigns/*, /api/files/*. */
export function campaignRoutes(ctx: HttpContext): Router {
  const { deps } = ctx;
  const router = Router();

  const load = async (id: string): Promise<Campaign> => {
    const campaign = await deps.repos.campaigns.get(id);
    if (!campaign) throw notFound('Campaign not found');
    return campaign;
  };

  /** Reject uploads for unknown campaigns before reading the request body. */
  const campaignExists: RequestHandler = async (req, _res, next) => {
    await load(idParam(req));
    next();
  };

  router.get('/campaigns', async (_req, res) => {
    res.json(await deps.repos.campaigns.list({ includeArchived: true }));
  });

  router.post('/campaigns', async (req, res) => {
    const body = parseBody(createBody, req.body);
    const campaign = await deps.repos.campaigns.create(body);
    deps.supervisor.wake();
    res.json(campaign);
  });

  router.get('/campaigns/:id', async (req, res) => {
    res.json(await load(idParam(req)));
  });

  router.patch('/campaigns/:id', async (req, res) => {
    const before = await load(idParam(req));
    const patch = parseBody(patchBody, req.body);
    const updated = await deps.repos.campaigns.update(before.id, patch);
    if (!updated) throw notFound('Campaign not found');
    if (updated.status === 'active' && before.status !== 'active') deps.supervisor.wake();
    res.json(updated);
  });

  router.delete('/campaigns/:id', async (req, res) => {
    const campaign = await load(idParam(req));
    const agent = await deps.supervisor.status();
    if (agent.currentRun?.campaignId === campaign.id) await deps.supervisor.stopRun();
    await deps.repos.campaigns.delete(campaign.id);
    ctx.log.info(`campaign ${campaign.id} deleted`);
    res.json({ ok: true });
  });

  router.post('/campaigns/:id/reonboard', async (req, res) => {
    const campaign = await load(idParam(req));
    const updated = await deps.repos.campaigns.update(campaign.id, { onboardedAt: null });
    if (!updated) throw notFound('Campaign not found');
    deps.supervisor.wake();
    res.json(updated);
  });

  router.get('/campaigns/:id/files', async (req, res) => {
    const campaign = await load(idParam(req));
    res.json(await deps.repos.files.list({ campaignId: campaign.id }));
  });

  router.post('/campaigns/:id/files', campaignExists, upload, async (req, res) => {
    const files = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) throw badRequest('Attach 1 to 10 files in the form field "files"');
    const stored: FileMeta[] = [];
    for (const file of files) {
      stored.push(
        await deps.ingest.ingestFile(idParam(req), {
          name: file.originalname || 'file',
          mime: file.mimetype || 'application/octet-stream',
          data: file.buffer,
        }),
      );
    }
    res.json(stored);
  });

  router.delete('/files/:id', async (req, res) => {
    const file = await deps.repos.files.get(idParam(req));
    if (!file) throw notFound('File not found');
    await deps.repos.files.delete(file.id);
    res.json({ ok: true });
  });

  router.get('/files/:id/download', async (req, res) => {
    const id = idParam(req);
    const [file, data] = await Promise.all([deps.repos.files.get(id), deps.repos.files.getData(id)]);
    if (!file || !data) throw notFound('File not found');
    res
      .set({ 'Content-Security-Policy': 'sandbox', 'Cache-Control': 'private, no-store' })
      .attachment(file.name)
      .type(file.mime || 'application/octet-stream')
      .send(data);
  });

  return router;
}
