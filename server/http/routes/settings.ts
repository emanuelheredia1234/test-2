import { Router } from 'express';
import { z } from 'zod';
import type { AiStatus, AppState, ProviderId } from '../../../shared/types';
import { MODEL_ROLES, PROVIDER_IDS } from '../../../shared/types';
import type { NotifyTestResult, UsageSummary } from '../../../shared/api';
import { badRequest, notFound } from '../../util/errors';
import { startOfUtcDay } from '../../util/misc';
import { deliverNotification } from '../../util/notify';
import type { HttpContext } from '../context';
import { oneOf, parseBody, queryInt } from '../validate';

const modelChoice = z.object({ provider: oneOf(PROVIDER_IDS), model: z.string().trim().min(1).max(120) }).nullable().optional();

/** '' or null clears the value; otherwise it must match `pattern`. */
const optionalUrl = (pattern: RegExp, message: string) =>
  z
    .union([z.string().trim().max(500), z.null()])
    .optional()
    .refine((v) => v === undefined || v === null || v === '' || pattern.test(v), { message })
    .transform((v) => (v === '' ? null : v));

const text = (max: number) => z.string().max(max).optional();

const settingsPatch = z.object({
  autonomy: z.enum(['full', 'balanced', 'supervised']).optional(),
  dailyBudgetUsd: z.number().min(0).max(10_000).optional(),
  spendAllowanceUsd: z.number().min(0).max(100_000).optional(),
  maxStepsPerTask: z.number().int().min(5).max(200).optional(),
  idleSeconds: z.number().int().min(0).max(3600).optional(),
  effort: z.enum(['low', 'medium', 'high']).optional(),
  models: z.object(Object.fromEntries(MODEL_ROLES.map((role) => [role, modelChoice]))).optional(),
  aiSource: z.enum(['keys', 'replit']).nullable().optional(),
  replitModels: z.object(Object.fromEntries(MODEL_ROLES.map((role) => [role, modelChoice]))).optional(),
  business: z
    .object({
      ownerName: text(200),
      businessName: text(200),
      email: text(200),
      phone: text(60),
      website: text(300),
      address: text(400),
      notes: text(4000),
    })
    .optional(),
  blockedDomains: z.array(z.string().trim().max(253)).max(200).optional(),
  learning: z.object({ enabled: z.boolean().optional(), everyHours: z.number().min(1).max(720).optional() }).optional(),
  review: z.object({ everyHours: z.number().min(1).max(720).optional() }).optional(),
  notifyWebhookUrl: optionalUrl(/^https:\/\//i, 'The notification webhook must be an https:// URL'),
  browser: z
    .object({
      width: z.number().int().min(800).max(1920).optional(),
      height: z.number().int().min(600).max(1200).optional(),
      cdpUrl: optionalUrl(/^(wss?|https?):\/\//i, 'The remote browser address must start with ws://, wss://, http:// or https://'),
    })
    .optional(),
});

const keyBody = z.object({ apiKey: z.string().trim().min(8, 'That key looks too short').max(500) });

function providerParam(id: string | undefined): ProviderId {
  if (!id || !PROVIDER_IDS.includes(id as ProviderId)) throw notFound('Unknown provider');
  return id as ProviderId;
}

/** /api/state, /api/settings, /api/providers/*, /api/agent/*. */
export function settingsRoutes(ctx: HttpContext): Router {
  const { deps } = ctx;
  const router = Router();

  router.get('/state', async (_req, res) => {
    const [agent, providers, configuredProviders, campaigns, ai] = await Promise.all([
      deps.supervisor.status(),
      deps.brain.status(),
      deps.brain.providers(),
      deps.repos.campaigns.list({ includeArchived: true }),
      deps.brain.aiStatus(),
    ]);
    const browser = deps.browser.status();
    const warnings: string[] = [];
    if (configuredProviders.length === 0) {
      warnings.push(
        ai.active === 'replit'
          ? 'Replit AI is selected but not available to this app: turn on Replit AI Integrations in Replit, or switch to your own API keys in Settings.'
          : ai.replit.available
            ? 'Your own API keys are selected but none is saved: add a key, or switch to Replit AI (billed to your Replit credits) in Settings so the agent can work.'
            : 'No AI provider key yet: add an Anthropic, OpenAI or Google key in Settings so the agent can work.',
      );
    }
    if (browser.lastError) warnings.push(`Cloud browser problem: ${browser.lastError}`);
    if (!deps.db.durable) {
      warnings.push(
        'Data is stored on a disk that is wiped when the app is redeployed. Add a PostgreSQL database (DATABASE_URL) to keep campaigns, leads and memory.',
      );
    }
    if (deps.box.source !== 'env') {
      warnings.push(
        deps.box.source === 'derived'
          ? 'APP_SECRET is not set: API keys and passwords are encrypted with a key derived from DATABASE_URL, so changing the database password would make them unreadable. Set an APP_SECRET secret.'
          : 'APP_SECRET is not set: API keys and passwords are encrypted with a key file on this disk, which a redeploy can lose. Set an APP_SECRET secret.',
      );
    }
    if (!deps.config.publicBaseUrl) {
      warnings.push('The public address of this app is unknown: set PUBLIC_BASE_URL so landing pages and tracked links point to the right place.');
    }
    const state: AppState = {
      appName: deps.config.appName,
      version: deps.config.version,
      publicBaseUrl: deps.publicBaseUrl(),
      agent,
      browser,
      providers,
      ai,
      campaigns,
      storage: { kind: deps.db.kind, durable: deps.db.durable },
      warnings,
    };
    res.json(state);
  });

  router.get('/settings', async (_req, res) => {
    res.json(await deps.settings.get());
  });

  router.patch('/settings', async (req, res) => {
    const settings = await deps.settings.update(parseBody(settingsPatch, req.body));
    deps.supervisor.wake();
    res.json(settings);
  });

  router.post('/settings/notify-test', async (_req, res) => {
    const { notifyWebhookUrl } = await deps.settings.get();
    if (!notifyWebhookUrl) throw badRequest('Save a notification webhook address first, then send a test.');
    const result = await deliverNotification(notifyWebhookUrl, {
      type: 'test',
      title: `Test notification from ${deps.config.appName}`,
      detail: 'This is a test sent from Settings → Notifications. Messages like this one arrive when the agent needs you, and for new leads and sales.',
      url: `${deps.publicBaseUrl()}/settings/notifications`,
    });
    ctx.log.info(result.ok ? 'test notification delivered' : `test notification failed: ${result.message}`);
    const body: NotifyTestResult = {
      ok: result.ok,
      status: result.status,
      message: result.ok ? `Sent. ${result.message}` : result.message,
    };
    res.json(body);
  });

  router.get('/usage', async (req, res) => {
    const days = queryInt(req, 'days', { min: 1, max: 365 }) ?? 30;
    const since = new Date(startOfUtcDay().getTime() - (days - 1) * 86_400_000);
    const rows = await deps.repos.usage.breakdown(since);
    const totals = { calls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0 };
    const bySource = { keys: 0, replit: 0 };
    for (const r of rows) {
      bySource[r.billing ?? 'keys'] += r.costUsd;
      totals.calls += r.calls;
      totals.inputTokens += r.inputTokens;
      totals.cachedTokens += r.cachedTokens;
      totals.outputTokens += r.outputTokens;
      totals.costUsd += r.costUsd;
    }
    const body: UsageSummary = { days, since: since.toISOString(), rows, totals, bySource };
    res.json(body);
  });

  router.get('/providers', async (_req, res) => {
    res.json(await deps.brain.status());
  });

  router.put('/providers/:id/key', async (req, res) => {
    const provider = providerParam(req.params.id);
    const { apiKey } = parseBody(keyBody, req.body);
    const status = await deps.brain.setKey(provider, apiKey);
    ctx.log.info(`API key for ${provider} saved`);
    deps.supervisor.wake();
    res.json(status);
  });

  router.delete('/providers/:id/key', async (req, res) => {
    const provider = providerParam(req.params.id);
    const status = await deps.brain.removeKey(provider);
    ctx.log.info(`API key for ${provider} removed`);
    deps.supervisor.wake();
    res.json(status);
  });

  router.get('/providers/:id/models', async (req, res) => {
    const source = req.query.source === undefined || req.query.source === 'keys' ? 'keys' : req.query.source === 'replit' ? 'replit' : null;
    if (!source) throw badRequest('source must be "keys" or "replit"');
    res.json(await deps.brain.models(providerParam(req.params.id), source));
  });

  router.get('/ai', async (_req, res) => {
    const body: AiStatus = await deps.brain.aiStatus();
    res.json(body);
  });

  router.post('/agent/enable', async (_req, res) => {
    res.json(await deps.supervisor.enable());
  });

  router.post('/agent/disable', async (_req, res) => {
    res.json(await deps.supervisor.disable());
  });

  router.post('/agent/stop-run', async (_req, res) => {
    res.json(await deps.supervisor.stopRun());
  });

  router.post('/agent/wake', async (_req, res) => {
    if (deps.supervisor.runNow) {
      res.json(await deps.supervisor.runNow());
      return;
    }
    deps.supervisor.wake();
    res.json(await deps.supervisor.status());
  });

  return router;
}
