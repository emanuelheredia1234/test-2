import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../../util/errors';
import { errorMessage } from '../../util/misc';
import type { HttpContext } from '../context';
import { parseBody } from '../validate';

const controlBody = z.object({ control: z.enum(['human', 'agent']) });

/** /api/browser/*. Failures to (re)start surface through BrowserStatus.lastError rather than as HTTP errors. */
export function browserRoutes(ctx: HttpContext): Router {
  const { deps } = ctx;
  const router = Router();

  router.get('/browser', (_req, res) => {
    res.json(deps.browser.status());
  });

  router.post('/browser/restart', async (_req, res) => {
    try {
      await deps.browser.restart();
    } catch (err) {
      ctx.log.warn('browser restart failed', err);
    }
    res.json(deps.browser.status());
  });

  router.post('/browser/control', (req, res) => {
    const { control } = parseBody(controlBody, req.body);
    deps.browser.setControl(control);
    res.json(deps.browser.status());
  });

  router.post('/browser/clear', async (_req, res) => {
    try {
      await deps.browser.clearState();
    } catch (err) {
      // Unlike a failed restart this must not look like success: the owner expects every login to be gone.
      ctx.log.warn('clearing the browser state failed', err);
      throw new HttpError(500, 'browser', `Could not clear the browser's logins: ${errorMessage(err)}`);
    }
    ctx.log.info('browser logins cleared by the owner');
    res.json(deps.browser.status());
  });

  return router;
}
