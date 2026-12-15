import { existsSync } from 'node:fs';
import path from 'node:path';
import express, { type RequestHandler } from 'express';
import type { Config } from '../config';
import { plainPage } from './html';

/** Paths that belong to the server, never to the single-page app. */
const SERVER_PREFIXES = ['/api/', '/ws/', '/p/', '/r/', '/f/', '/t/', '/hook/'];
const SERVER_PATHS = new Set(['/api', '/ws', '/healthz']);

/**
 * The built dashboard (config.webDir): Vite's content-hashed files under /assets are cached for a year,
 * everything else (index.html, manifest, icons) is revalidated on every load so a redeploy shows up at once.
 */
export function dashboardStatic(config: Config): RequestHandler {
  const assetsDir = path.join(path.resolve(config.webDir), 'assets') + path.sep;
  return express.static(config.webDir, {
    index: false,
    redirect: false,
    setHeaders(res, filePath) {
      res.setHeader('Cache-Control', filePath.startsWith(assetsDir) ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  });
}

/** Serves index.html for client-side routes; a short explanation when the dashboard has not been built. */
export function spaFallback(config: Config): RequestHandler {
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (SERVER_PATHS.has(req.path) || SERVER_PREFIXES.some((p) => req.path.startsWith(p))) return next();
    // A missing file (/assets/x.js, /logo.png) is a 404, not the app shell served as the wrong type.
    if (path.posix.basename(req.path).includes('.')) return next();
    if (!req.accepts('html')) return next();
    const index = path.join(path.resolve(config.webDir), 'index.html');
    if (!existsSync(index)) {
      res
        .status(503)
        .set('Cache-Control', 'no-store')
        .type('html')
        .send(
          plainPage(`${config.appName} is running`, [
            'The dashboard has not been built yet, so there is nothing to show here. The server and its API are up.',
            'Build it with “npm run build” (or “npm run build:web”) and reload this page. During development you can instead run “npm run dev:web” and open the Vite address it prints.',
          ]),
        );
      return;
    }
    res.sendFile(index, { headers: { 'Cache-Control': 'no-cache' } });
  };
}
