import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProviderId } from '../shared/types';
import { detectReplitAi, type ReplitEndpoint } from './llm/replit';

/**
 * Static process configuration, read once from the environment at boot.
 * Owner-editable settings (autonomy, budget, models...) live in the database: see server/settings.ts.
 *
 * Environment variables (all optional):
 *   PORT                 HTTP port (default 5000; Replit maps it to 80/443)
 *   HOST                 bind address (default 0.0.0.0)
 *   DATABASE_URL         PostgreSQL connection string. Without it an embedded PGlite database in DATA_DIR is used.
 *   DATA_DIR             local data directory (default ./.data): PGlite files, browser profile, key file
 *   ADMIN_PASSWORD       dashboard password. Without it the first visitor must enter the one-time setup code from the log.
 *   APP_SECRET           master secret used to encrypt API keys, account passwords and the browser login state
 *   ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY (or GOOGLE_API_KEY)   provider keys (can also be entered in the UI)
 *   AI_INTEGRATIONS_<ANTHROPIC|OPENAI|GEMINI>_API_KEY + _BASE_URL   Replit AI Integrations (set by Replit when the owner
 *                        approves it); the AI can then be billed to Replit credits instead (see server/llm/replit.ts)
 *   PUBLIC_BASE_URL      externally reachable origin, e.g. https://sell.example.com (auto-detected on Replit)
 *   CHROMIUM_PATH        Chromium/Chrome executable (auto-detected when unset)
 *   BROWSER_CDP_URL      connect to a remote browser over CDP instead of launching a local one
 *   BROWSER_HEADLESS     "false" to launch a headed browser (needs a display); default true
 *   APP_NAME             display name (default "Rainmaker")
 *   AGENT_AUTOSTART      "false" to boot with the agent loop not started (tests); default true
 *   LOG_LEVEL            debug | info | warn | error (default info)
 *   TRUST_PROXY          reverse proxies in front of the app whose X-Forwarded-For entries are trusted: a hop count
 *                        (default 1, Replit's TLS proxy), 0 when clients connect directly, or a list of proxy
 *                        addresses/subnets. Rate limits and visitor counts key on the client address it yields.
 */
export interface Config {
  appName: string;
  version: string;
  port: number;
  host: string;
  nodeEnv: string;
  /** Absolute path of the repository / working directory root. */
  rootDir: string;
  dataDir: string;
  /** Directory with the built dashboard (dist/web); may not exist in dev. */
  webDir: string;
  databaseUrl: string | null;
  adminPassword: string | null;
  appSecret: string | null;
  envKeys: { anthropic: string | null; openai: string | null; google: string | null };
  /** Replit AI Integrations present in the environment, per provider (credentials: never log or return them). */
  replitAi: Partial<Record<ProviderId, ReplitEndpoint>>;
  /** Origin configured through PUBLIC_BASE_URL or detected from Replit's environment; null when unknown. */
  publicBaseUrl: string | null;
  chromiumPath: string | null;
  /** false: a wrong CHROMIUM_PATH is fatal instead of falling back to the automatic search (tests). Default true. */
  chromiumFallback?: boolean;
  browserCdpUrl: string | null;
  browserHeadless: boolean;
  agentAutostart: boolean;
  isReplit: boolean;
  /** true inside a published Replit deployment (as opposed to the development workspace). */
  isDeployment: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** Express 'trust proxy' value from TRUST_PROXY (hop count or proxy address list); undefined = 1 hop. */
  trustProxy?: number | string;
}

/** TRUST_PROXY: a hop count, "false"/"0" for direct connections, or a comma-separated list of proxy addresses. */
function parseTrustProxy(raw: string | null): number | string | undefined {
  if (!raw) return undefined;
  if (/^(false|no|off)$/i.test(raw)) return 0;
  if (/^\d+$/.test(raw)) return Number(raw);
  // "true" would trust every X-Forwarded-For entry, which lets any client choose its own address: refuse it.
  if (/^(true|yes|on)$/i.test(raw)) return undefined;
  return raw;
}

function env(name: string): string | null {
  const v = process.env[name];
  if (v === undefined) return null;
  const t = v.trim();
  return t === '' ? null : t;
}

function findRootDir(): string {
  // Works both from source (server/config.ts) and from the bundle (dist/server/index.js).
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (existsSync(path.join(dir, 'package.json'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return process.cwd();
}

function readVersion(rootDir: string): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function detectPublicBaseUrl(port: number): string | null {
  const explicit = env('PUBLIC_BASE_URL');
  if (explicit) return explicit.replace(/\/+$/, '');
  // Published deployments list their domains (comma separated) in REPLIT_DOMAINS;
  // the development workspace exposes REPLIT_DEV_DOMAIN.
  const deployed = env('REPLIT_DEPLOYMENT') ? env('REPLIT_DOMAINS') : null;
  const first = (deployed ?? env('REPLIT_DEV_DOMAIN') ?? env('REPLIT_DOMAINS'))?.split(',')[0]?.trim();
  if (first) return `https://${first}`;
  void port;
  return null;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const rootDir = overrides.rootDir ?? findRootDir();
  const port = Number(env('PORT') ?? 5000);
  const dataDir = path.resolve(rootDir, env('DATA_DIR') ?? '.data');
  const logLevel = (env('LOG_LEVEL') ?? 'info') as Config['logLevel'];
  const config: Config = {
    appName: env('APP_NAME') ?? 'Rainmaker',
    version: readVersion(rootDir),
    port: Number.isFinite(port) && port > 0 ? port : 5000,
    host: env('HOST') ?? '0.0.0.0',
    nodeEnv: env('NODE_ENV') ?? 'development',
    rootDir,
    dataDir,
    webDir: path.join(rootDir, 'dist', 'web'),
    databaseUrl: env('DATABASE_URL'),
    adminPassword: env('ADMIN_PASSWORD'),
    appSecret: env('APP_SECRET'),
    envKeys: {
      anthropic: env('ANTHROPIC_API_KEY'),
      openai: env('OPENAI_API_KEY'),
      google: env('GEMINI_API_KEY') ?? env('GOOGLE_API_KEY') ?? env('GOOGLE_GENERATIVE_AI_API_KEY'),
    },
    replitAi: detectReplitAi(process.env),
    publicBaseUrl: detectPublicBaseUrl(port),
    chromiumPath: env('CHROMIUM_PATH') ?? env('PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'),
    browserCdpUrl: env('BROWSER_CDP_URL'),
    browserHeadless: (env('BROWSER_HEADLESS') ?? 'true').toLowerCase() !== 'false',
    agentAutostart: (env('AGENT_AUTOSTART') ?? 'true').toLowerCase() !== 'false',
    isReplit: Boolean(env('REPL_ID') || env('REPLIT_DEV_DOMAIN') || env('REPLIT_DEPLOYMENT')),
    isDeployment: Boolean(env('REPLIT_DEPLOYMENT')),
    logLevel: ['debug', 'info', 'warn', 'error'].includes(logLevel) ? logLevel : 'info',
    trustProxy: parseTrustProxy(env('TRUST_PROXY')),
    ...overrides,
  };
  mkdirSync(config.dataDir, { recursive: true });
  return config;
}
