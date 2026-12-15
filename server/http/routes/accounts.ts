import { Router } from 'express';
import { z } from 'zod';
import type { AccountPatch } from '../../db/repos';
import { notFound } from '../../util/errors';
import { hostOf } from '../../util/misc';
import type { HttpContext } from '../context';
import { idParam, idString, optionalWebUrl, parseBody } from '../validate';

/** "https://www.facebook.com/login" or "Facebook.com" → "facebook.com". */
const site = z
  .string()
  .trim()
  .min(1, 'Name the site, e.g. facebook.com')
  .max(253)
  .transform((value, ctx) => {
    const host = hostOf(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    if (!host || !/^[a-z0-9.-]+$/.test(host)) {
      ctx.addIssue({ code: 'custom', message: 'Use the site’s domain, e.g. facebook.com' });
      return z.NEVER;
    }
    return host;
  });

const status = z.enum(['active', 'needs_login', 'needs_verification', 'blocked']);

const fields = {
  campaignId: idString.nullable().optional(),
  label: z.string().trim().max(200).optional(),
  username: z.string().trim().max(320),
  password: z.string().max(500).optional(),
  loginUrl: optionalWebUrl,
  notes: z.string().max(5000).optional(),
  status: status.optional(),
};

// On create, '' and null both mean "no password" (AccountInput.password is `string | null`).
const createBody = z.object({ site, ...fields, password: z.string().max(500).nullable().optional() });
const patchBody = z.object({
  ...fields,
  site: site.optional(),
  username: fields.username.optional(),
  // An empty password field in a form means "keep the stored one"; null clears it.
  password: z.string().max(500).nullable().optional(),
});

/** /api/accounts/*. Passwords are write-only except through the explicit reveal route. */
export function accountRoutes(ctx: HttpContext): Router {
  const { deps } = ctx;
  const router = Router();

  const checkCampaign = async (id: string | null | undefined): Promise<void> => {
    if (id && !(await deps.repos.campaigns.get(id))) throw notFound('Campaign not found');
  };

  router.get('/accounts', async (_req, res) => {
    res.json(await deps.repos.accounts.list());
  });

  router.post('/accounts', async (req, res) => {
    const body = parseBody(createBody, req.body);
    await checkCampaign(body.campaignId);
    const account = await deps.repos.accounts.create({ ...body, password: body.password || null, createdBy: 'owner' });
    res.json(account);
  });

  router.patch('/accounts/:id', async (req, res) => {
    const id = idParam(req);
    const body = parseBody(patchBody, req.body);
    await checkCampaign(body.campaignId);
    const patch: AccountPatch = { ...body, password: body.password === '' ? undefined : body.password };
    const account = await deps.repos.accounts.update(id, patch);
    if (!account) throw notFound('Account not found');
    res.json(account);
  });

  router.delete('/accounts/:id', async (req, res) => {
    const account = await deps.repos.accounts.get(idParam(req));
    if (!account) throw notFound('Account not found');
    await deps.repos.accounts.delete(account.id);
    res.json({ ok: true });
  });

  router.post('/accounts/:id/reveal', async (req, res) => {
    const id = idParam(req);
    const secret = await deps.repos.accounts.getSecret(id);
    if (!secret) throw notFound('Account not found');
    ctx.log.info(`account ${id} credentials revealed to the owner`);
    res.set('Cache-Control', 'no-store').json(secret);
  });

  return router;
}
