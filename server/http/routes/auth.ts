import { Router } from 'express';
import { z } from 'zod';
import type { HttpContext } from '../context';
import { parseBody } from '../validate';

const password = z.string().min(8, 'Use at least 8 characters').max(256, 'Use at most 256 characters');

const setupBody = z.object({ setupCode: z.string().max(64).optional(), password });
const loginBody = z.object({ password: z.string().min(1, 'Enter the password').max(256) });
const changeBody = z.object({ currentPassword: z.string().min(1).max(256), newPassword: password });

/** /api/auth/* — reachable without a session (except the password change). */
export function authRoutes(ctx: HttpContext): Router {
  const { auth } = ctx;
  const router = Router();

  router.get('/state', async (req, res) => {
    res.json(await auth.state(req));
  });

  router.post('/setup', async (req, res) => {
    res.json(await auth.setup(req, res, parseBody(setupBody, req.body)));
  });

  router.post('/login', async (req, res) => {
    res.json(await auth.login(req, res, parseBody(loginBody, req.body).password));
  });

  router.post('/logout', (req, res) => {
    auth.logout(req, res);
    res.json({ ok: true });
  });

  router.post('/password', async (req, res) => {
    await auth.requireSession(req, res);
    await auth.changePassword(req, res, parseBody(changeBody, req.body));
    res.json({ ok: true });
  });

  return router;
}
