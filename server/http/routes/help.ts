import { Router } from 'express';
import { z } from 'zod';
import type { HelpRequest } from '../../../shared/types';
import { conflict, notFound } from '../../util/errors';
import { truncate } from '../../util/misc';
import type { HttpContext } from '../context';
import { idParam, idString, parseBody, queryEnum, queryInt, queryString } from '../validate';

const BROWSER_KINDS = new Set<HelpRequest['kind']>(['login', 'captcha', 'verification', 'payment']);

const resolveBody = z.object({ response: z.string().trim().max(5000).default('') });
const messageBody = z.object({
  campaignId: idString.nullable().default(null),
  content: z.string().trim().min(1, 'Write a message').max(10_000),
});

/** /api/help/*, /api/messages. */
export function helpRoutes(ctx: HttpContext): Router {
  const { deps } = ctx;
  const router = Router();

  /** Shared tail of resolve/dismiss: tell the feed and the supervisor. */
  const closed = async (help: HelpRequest, title: string): Promise<void> => {
    const level = help.status === 'resolved' ? 'success' : 'info';
    await deps.bus.emit({ type: 'help.resolved', level, campaignId: help.campaignId, runId: help.runId, title, data: { help } });
    // "Done" on a sign-in/CAPTCHA/verification/payment request means the owner is finished with the browser.
    if (help.status === 'resolved' && BROWSER_KINDS.has(help.kind) && deps.browser.control() === 'human') {
      deps.browser.setControl('agent');
    }
    await deps.supervisor.onHelpClosed(help);
  };

  const missingOrClosed = async (id: string): Promise<never> => {
    if (await deps.repos.help.get(id)) throw conflict('This request was already answered or dismissed');
    throw notFound('Help request not found');
  };

  router.get('/help', async (req, res) => {
    res.json(
      await deps.repos.help.list({
        status: queryEnum(req, 'status', ['open', 'all'] as const) ?? 'open',
        campaignId: queryString(req, 'campaignId', 64),
      }),
    );
  });

  router.post('/help/:id/resolve', async (req, res) => {
    const id = idParam(req);
    const { response } = parseBody(resolveBody, req.body);
    const help = (await deps.repos.help.resolve(id, response || 'Done')) ?? (await missingOrClosed(id));
    await closed(help, `You answered: ${truncate(help.title, 120)}`);
    res.json(help);
  });

  router.post('/help/:id/dismiss', async (req, res) => {
    const id = idParam(req);
    const help = (await deps.repos.help.dismiss(id)) ?? (await missingOrClosed(id));
    await closed(help, `You dismissed: ${truncate(help.title, 120)}`);
    res.json(help);
  });

  router.get('/messages', async (req, res) => {
    res.json(
      await deps.repos.messages.list({
        campaignId: queryString(req, 'campaignId', 64),
        limit: queryInt(req, 'limit', { min: 1, max: 500 }),
      }),
    );
  });

  router.post('/messages', async (req, res) => {
    const body = parseBody(messageBody, req.body);
    if (body.campaignId && !(await deps.repos.campaigns.get(body.campaignId))) throw notFound('Campaign not found');
    const message = await deps.repos.messages.add({ campaignId: body.campaignId, role: 'owner', content: body.content });
    await deps.bus.emit({
      type: 'message',
      level: 'info',
      campaignId: message.campaignId,
      title: `You: ${truncate(message.content.replace(/\s+/g, ' '), 120)}`,
      data: { message },
    });
    deps.supervisor.onOwnerMessage(message);
    res.json(message);
  });

  return router;
}
