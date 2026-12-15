import http from 'node:http';
import express, { Router } from 'express';
import type { Deps } from '../deps';
import { createAuthService } from './auth';
import type { HttpContext } from './context';
import { errorHandler, notFoundHandler } from './errors';
import { createLiveServer } from './live';
import { accountRoutes } from './routes/accounts';
import { authRoutes } from './routes/auth';
import { browserRoutes } from './routes/browser';
import { campaignRoutes } from './routes/campaigns';
import { eventRoutes } from './routes/events';
import { helpRoutes } from './routes/help';
import { memoryRoutes } from './routes/memory';
import { publicRoutes } from './routes/public';
import { sellingRoutes } from './routes/selling';
import { settingsRoutes } from './routes/settings';
import { taskRoutes } from './routes/tasks';
import { trackingRoutes } from './routes/tracking';
import { csrfGuard, dashboardHeaders } from './security';
import { dashboardStatic, spaFallback } from './static';

export interface HttpServer {
  app: import('express').Express;
  server: import('node:http').Server;
  /** Start listening; resolves with the bound port. */
  listen(port?: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

export function createHttpServer(deps: Deps): HttpServer {
  const log = deps.log.child('http');
  const auth = createAuthService({ config: deps.config, box: deps.box, repos: deps.repos, log });
  const ctx: HttpContext = { deps, log, auth, connections: new Set() };

  const app = express();
  app.disable('x-powered-by');
  // Replit's TLS proxy is one hop; other set-ups say how many (or which) proxies append X-Forwarded-For entries.
  app.set('trust proxy', deps.config.trustProxy ?? 1);
  app.set('etag', 'weak');

  // Public, buyer-facing routes: no session, their own limits and headers (landing pages are sandboxed).
  app.use(publicRoutes(ctx));
  app.use(trackingRoutes(ctx));

  // Everything below is the owner's dashboard.
  app.use(dashboardHeaders);

  const api = Router();
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  api.use(csrfGuard(() => deps.config.publicBaseUrl));
  api.use('/auth', express.json({ limit: '16kb' }), authRoutes(ctx));
  api.use(async (req, res, next) => {
    await auth.requireSession(req, res);
    next();
  });
  // Large bodies are only read once the caller is known to be the owner.
  api.use(express.json({ limit: '2mb' }));
  api.use(settingsRoutes(ctx));
  api.use(campaignRoutes(ctx));
  api.use(taskRoutes(ctx));
  api.use(eventRoutes(ctx));
  api.use(memoryRoutes(ctx));
  api.use(helpRoutes(ctx));
  api.use(sellingRoutes(ctx));
  api.use(accountRoutes(ctx));
  api.use(browserRoutes(ctx));
  api.use(notFoundHandler);
  app.use('/api', api);

  app.use(dashboardStatic(deps.config));
  app.use(spaFallback(deps.config));
  app.use(notFoundHandler);
  app.use(errorHandler(log));

  const server = http.createServer(app);
  const live = createLiveServer(ctx);
  server.on('upgrade', (req, socket, head) => live.handleUpgrade(req, socket, head));

  return {
    app,
    server,
    async listen(port = deps.config.port, host = deps.config.host) {
      await auth.ready;
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.off('error', onError);
          resolve();
        });
      });
      const address = server.address();
      const bound = typeof address === 'object' && address ? address.port : port;
      log.info(`listening on http://${host}:${bound}`);
      return bound;
    },
    async close() {
      for (const closeConnection of [...ctx.connections]) closeConnection();
      live.close();
      if (!server.listening) return;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
        // Streams that ignored the close above must not hold shutdown hostage.
        setTimeout(() => server.closeAllConnections(), 2000).unref();
      });
    },
  };
}
