import { buildAdminApp, buildApp } from './app.js';
import { ConfigError, DEFAULT_CONFIG_PATH, loadConfig } from './config/index.js';
import { buildDeps } from './container.js';
import { createLogger } from './observability/index.js';

async function main(): Promise<void> {
  const logger = createLogger({ level: process.env.LOG_LEVEL ?? 'info' });
  const configPath = process.env.GATEWAY_CONFIG ?? DEFAULT_CONFIG_PATH;

  let deps;
  try {
    deps = buildDeps(loadConfig(configPath, process.env), { logger });
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  await deps.start();
  const { host, port, adminPort, adminHost, shutdownGraceMs } = deps.config.server;
  const app = buildApp(deps);
  const admin = adminPort === undefined ? undefined : buildAdminApp(deps);
  await app.listen({ host, port });
  if (admin && adminPort !== undefined) {
    await admin.listen({ host: adminHost ?? host, port: adminPort });
  }

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down: draining in-flight requests');
    deps.readiness.startDraining();

    const forceExit = setTimeout(() => {
      logger.warn({ shutdownGraceMs }, 'grace period elapsed; exiting with requests in flight');
      process.exit(1);
    }, shutdownGraceMs);
    forceExit.unref();

    // close() stops accepting connections and resolves once in-flight requests have finished.
    // The admin listener closes last so probes keep seeing "shutting_down" while traffic drains;
    // then the limit store connection closes and buffered spans are flushed.
    const close = async (): Promise<void> => {
      await app.close();
      await admin?.close();
      await deps.close();
    };
    close().then(
      () => {
        logger.info('shutdown complete');
        process.exit(0);
      },
      (error: unknown) => {
        logger.error({ err: error }, 'error during shutdown');
        process.exit(1);
      },
    );
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((error: unknown) => {
  process.stderr.write(
    `Fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
