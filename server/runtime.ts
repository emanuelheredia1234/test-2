import { createSupervisor } from './agent/supervisor';
import { createBrowserController } from './browser/controller';
import { loadConfig, type Config } from './config';
import { createCryptoBox } from './crypto/box';
import { migrate, openDb } from './db';
import { createRepos } from './db/repos';
import type { Deps } from './deps';
import { createEventBus } from './events';
import { createHttpServer, type HttpServer } from './http/app';
import { createIngestService } from './ingest';
import { createBrain } from './llm/brain';
import { createMarketingService } from './marketing';
import { createResearchService } from './research';
import { createSettingsStore } from './settings';
import { createLogger, setLogLevel } from './util/log';
import { errorMessage } from './util/misc';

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
}

/**
 * Builds every module once and wires them together. Order matters only where a module is handed a collaborator:
 * storage → settings/events → brain → browser → research → ingest/marketing → supervisor → http.
 */
export async function createRuntime(overrides: Partial<Config> = {}, opts: RuntimeOptions = {}): Promise<Runtime> {
  const config = loadConfig(overrides);
  setLogLevel(config.logLevel);
  const log = createLogger('app');

  const db = await openDb(config, { memory: opts.memoryDb });
  await migrate(db);
  const box = createCryptoBox(config);

  let boundPort = opts.port ?? config.port;
  const publicBaseUrl = (): string => config.publicBaseUrl ?? `http://localhost:${boundPort}`;
  /** The agent may open the app's own public pages (its landing pages) even when that origin is local. */
  const ownHosts = (): string[] => {
    try {
      return [new URL(publicBaseUrl()).hostname];
    } catch {
      return [];
    }
  };

  const repos = createRepos(db, box, { publicBaseUrl });
  const bus = createEventBus(repos);
  const settings = createSettingsStore(repos);
  const brain = createBrain({ repos, settings, config, log: log.child('brain') });
  const browser = createBrowserController({ config, repos, box, settings, bus, allowHosts: ownHosts, log: log.child('browser') });
  const research = createResearchService({ brain, settings, config, log: log.child('research') });
  const ingest = createIngestService({ repos, brain, research, settings, config, log: log.child('ingest') });
  const marketing = createMarketingService({ repos, bus, brain, box, settings, config, publicBaseUrl, log: log.child('marketing') });

  // The supervisor needs the finished container and is itself part of it.
  const deps = { config, db, repos, box, bus, settings, brain, browser, research, marketing, ingest, publicBaseUrl, log } as Deps;
  deps.supervisor = createSupervisor(deps);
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
        await step('database', () => db.close());
      })();
      return stopping;
    },
  };
}
