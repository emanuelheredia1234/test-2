import type { ProviderId } from '../shared/types';
import { createSupervisor, type SupervisorOverrides } from './agent/supervisor';
import { createBrowserController } from './browser/controller';
import { loadConfig, type Config } from './config';
import { createCryptoBox } from './crypto/box';
import { migrate, openDb, type Db } from './db';
import { createRepos } from './db/repos';
import type { Deps } from './deps';
import { createEventBus } from './events';
import { createHttpServer, type HttpServer } from './http/app';
import { createIngestService } from './ingest';
import { createBrain } from './llm/brain';
import { createMarketingService } from './marketing';
import { createResearchService } from './research';
import type { ProviderFactory } from './llm/types';
import { createSettingsStore } from './settings';
import { createLogger, setLogLevel } from './util/log';
import { errorMessage } from './util/misc';
import { safeFetch } from './util/net';

export interface Runtime {
  deps: Deps;
  http: HttpServer;
  /** Listen and start the agent loop; resolves with the bound port. */
  start(): Promise<number>;
  /** Stop the agent, save the browser's login state, close the server and the database. */
  stop(): Promise<void>;
}

export interface RuntimeOptions {
  /** Use a throw-away in-memory database (tests, the doctor). */
  memoryDb?: boolean;
  /** Port to bind instead of config.port (0 = any free port). */
  port?: number;
  /**
   * TEST ONLY (the end-to-end harness in tests/e2e). Set only from code, never from the environment; production
   * (server/index.ts, the doctor) leaves it undefined and gets every default unchanged.
   */
  testing?: RuntimeTestHooks;
}

/** TEST ONLY: the few seams the end-to-end harness needs to boot the real application offline. */
export interface RuntimeTestHooks {
  /** Replace the vendor adapters with scripted providers; the real brain (routing, budget, usage, retries) still runs. */
  llmFactories?: Partial<Record<ProviderId, ProviderFactory>>;
  /**
   * Host names (e.g. "127.0.0.1") that the cloud browser and the research/ingest fetcher may open although they are
   * private, so local fixture sites can stand in for real websites. Every other address stays guarded.
   */
  allowPrivateHosts?: string[];
  /** Supervisor clock and timing (short waits, moving time forward). */
  supervisor?: Omit<SupervisorOverrides, 'runLoop'>;
  /** Use this open database instead of opening one; stop() leaves it open so a restart can reuse it. */
  db?: Db;
  /** Shorter automatic hand-back of the browser after the owner leaves it idle (instead of 10 minutes). */
  browserControl?: { idleReleaseMs?: number; checkMs?: number };
}

/**
 * Builds every module once and wires them together. Order matters only where a module is handed a collaborator:
 * storage → settings/events → brain → browser → research → ingest/marketing → supervisor → http.
 */
export async function createRuntime(overrides: Partial<Config> = {}, opts: RuntimeOptions = {}): Promise<Runtime> {
  const config = loadConfig(overrides);
  setLogLevel(config.logLevel);
  const log = createLogger('app');

  const testing = opts.testing ?? {};
  const db = testing.db ?? (await openDb(config, { memory: opts.memoryDb }));
  await migrate(db);
  const box = createCryptoBox(config);

  let boundPort = opts.port ?? config.port;
  const publicBaseUrl = (): string => config.publicBaseUrl ?? `http://localhost:${boundPort}`;
  /** The agent may open the app's own public pages (its landing pages) even when that origin is local. */
  const extraHosts = [...(testing.allowPrivateHosts ?? [])];
  const ownHosts = (): string[] => {
    try {
      return [new URL(publicBaseUrl()).hostname, ...extraHosts];
    } catch {
      return [...extraHosts];
    }
  };

  const repos = createRepos(db, box, { publicBaseUrl });
  const bus = createEventBus(repos);
  const settings = createSettingsStore(repos);
  const brain = createBrain({ repos, settings, config, factories: testing.llmFactories, log: log.child('brain') });
  const browser = createBrowserController({ config, repos, box, settings, bus, allowHosts: ownHosts, log: log.child('browser'), controlTiming: testing.browserControl });
  // Same policy as the services' default fetcher (public addresses only, every redirect re-checked) plus the test hosts.
  const fetcher =
    extraHosts.length > 0
      ? async (url: string, init?: RequestInit) => safeFetch(url, { ...init, policy: { blockedDomains: (await settings.get()).blockedDomains, allowHosts: extraHosts } })
      : undefined;
  const research = createResearchService({ brain, settings, config, fetcher, log: log.child('research') });
  const ingest = createIngestService({ repos, brain, research, settings, config, fetcher, log: log.child('ingest') });
  const marketing = createMarketingService({ repos, bus, brain, box, settings, config, publicBaseUrl, log: log.child('marketing') });

  // The supervisor needs the finished container and is itself part of it.
  const deps = { config, db, repos, box, bus, settings, brain, browser, research, marketing, ingest, publicBaseUrl, log } as Deps;
  deps.supervisor = createSupervisor(deps, testing.supervisor);
  const http = createHttpServer(deps);

  let stopping: Promise<void> | null = null;
  return {
    deps,
    http,
    async start() {
      boundPort = await http.listen(opts.port ?? config.port, config.host);
      deps.supervisor.start();
      return boundPort;
    },
    stop() {
      stopping ??= (async () => {
        const step = async (name: string, fn: () => Promise<void>) => {
          try {
            await fn();
          } catch (err) {
            log.warn(`shutdown: ${name} failed: ${errorMessage(err)}`);
          }
        };
        await step('agent', () => deps.supervisor.shutdown());
        await step('browser', () => browser.stop());
        await step('http', () => http.close());
        if (!testing.db) await step('database', () => db.close());
      })();
      return stopping;
    },
  };
}
