import { buildAdminApp, buildApp } from './app.js';
import { ConfigError, DEFAULT_CONFIG_PATH, loadConfig } from './config/index.js';
import { buildDeps } from './container.js';
import { createLogger } from './observability/index.js';
import { GracefulShutdown } from './shutdown.js';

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
  const { host, port, adminPort, adminHost, shutdownDelayMs, shutdownGraceMs } = deps.config.server;
  const app = buildApp(deps);
  const admin = adminPort === undefined ? undefined : buildAdminApp(deps);
  await app.listen({ host, port });
  if (admin && adminPort !== undefined) {
    await admin.listen({ host: adminHost ?? host, port: adminPort });
  }

  const shutdown = new GracefulShutdown({
    app,
    admin,
    lifecycle: deps.lifecycle,
    clock: deps.clock,
    logger,
    delayMs: shutdownDelayMs,
    graceMs: shutdownGraceMs,
    closeDeps: () => deps.close(),
    exit: (code) => process.exit(code),
  });
  // `on`, not `once`: a second signal reaches the handler, which then exits immediately.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, (received) => void shutdown.onSignal(received));
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `Fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
