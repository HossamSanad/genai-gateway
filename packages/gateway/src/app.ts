import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { createAuthHook } from './auth/index.js';
import type { GatewayDeps } from './container.js';
import { chatCompletionsRoute } from './routes/chat-completions.js';
import { registerErrorHandling } from './routes/error-handler.js';
import { generateRequestId, registerLifecycleHooks } from './routes/hooks.js';
import { modelsRoute } from './routes/models.js';
import { operationalRoutes } from './routes/operational.js';

/**
 * Builds the HTTP application from fully constructed dependencies. No side effects: it neither
 * listens nor reads the environment, so tests drive it with `inject`. Plugins load lazily on the
 * first `inject`, `listen` or `ready` call.
 */
export function buildApp(deps: GatewayDeps): FastifyInstance {
  const logger: FastifyBaseLogger = deps.logger;
  const app = Fastify({
    loggerInstance: logger,
    bodyLimit: deps.config.server.bodyLimitBytes,
    genReqId: generateRequestId,
    // The lifecycle hooks write the single access-log line per request.
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'requestId',
    }),
    return503OnClosing: true,
  });

  // JSON only: without this, text/plain bodies would reach validation as strings.
  app.removeContentTypeParser('text/plain');

  app.decorateRequest('tenant', null);
  app.decorateRequest('gateway', null);

  registerLifecycleHooks(app, deps);
  registerErrorHandling(app, deps);

  void app.register(operationalRoutes(deps));
  void app.register(
    async (v1) => {
      v1.addHook('onRequest', createAuthHook(deps.authenticator));
      await v1.register(chatCompletionsRoute(deps));
      await v1.register(modelsRoute(deps));
    },
    { prefix: '/v1' },
  );

  return app;
}
