import { createRuntime } from './runtime';
import { createLogger } from './util/log';
import { errorMessage } from './util/misc';

const log = createLogger('app');

async function main(): Promise<void> {
  const runtime = await createRuntime();
  const { config } = runtime.deps;
  const port = await runtime.start();
  log.info(`${config.appName} ${config.version} is listening on ${config.host}:${port} - open ${runtime.deps.publicBaseUrl()}`);
  if (!runtime.deps.db.durable) {
    log.warn('No DATABASE_URL: data is kept in a local embedded database and is lost when this disk is replaced (e.g. on redeploy).');
  }

  let closing = false;
  const shutdown = (signal: string, code = 0) => {
    if (closing) return;
    closing = true;
    log.info(`${signal}: shutting down`);
    // Never hang a redeploy: give the browser a moment to save its login state, then leave.
    const timer = setTimeout(() => process.exit(code), 15_000);
    timer.unref();
    void runtime.stop().finally(() => process.exit(code));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  // A background task must never take the whole 24/7 agent down.
  process.on('unhandledRejection', (reason) => log.error(`unhandled rejection: ${errorMessage(reason)}`, reason));
  process.on('uncaughtException', (err) => {
    log.error(`uncaught exception: ${errorMessage(err)}`, err);
    shutdown('uncaughtException', 1);
  });
}

main().catch((err) => {
  log.error(`failed to start: ${errorMessage(err)}`, err);
  process.exit(1);
});
