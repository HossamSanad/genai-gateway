import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { createAuthHook } from './auth/index.js';
import type { GatewayDeps } from './container.js';
import { GatewayError } from './errors.js';
import { chatCompletionsRoute } from './routes/chat-completions.js';
import { registerErrorHandling } from './routes/error-handler.js';
import { generateRequestId, registerLifecycleHooks } from './routes/hooks.js';
import { modelsRoute } from './routes/models.js';
import { operationalRoutes } from './routes/operational.js';

/** A Fastify instance with the gateway's server limits, lifecycle hooks and error handling. */
function createServer(deps: GatewayDeps): FastifyInstance {
  const logger: FastifyBaseLogger = deps.logger;
  const server = deps.config.server;
  const app = Fastify({
    loggerInstance: logger,
    bodyLimit: server.bodyLimitBytes,
    genReqId: generateRequestId,
    // Fastify's default of 0 disables Node's request timeout, which would let a client trickle a
    // body forever. These bound how long a client may take to send its request.
    requestTimeout: server.requestTimeoutMs,
    keepAliveTimeout: server.keepAliveTimeoutMs,
    connectionTimeout: server.socketIdleTimeoutMs,
    http: {
      maxHeaderSize: server.maxHeaderBytes,
      headersTimeout: server.headersTimeoutMs,
      requestTimeout: server.requestTimeoutMs,
      // How often Node enforces the two timeouts above; its default (30 s) would let a slowloris
      // client hold a connection for up to 30 s longer than configured.
      connectionsCheckingInterval: Math.min(1_000, server.headersTimeoutMs),
    },
    // The lifecycle hooks write the single access-log line per request.
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'requestId',
    }),
    // Requests that arrive on an open connection while the listener drains are refused by the
    // gateway's own hook (buildApp), with the error envelope and x-request-id.
    return503OnClosing: false,
  });

  // JSON only: without this, text/plain bodies would reach validation as strings.
  app.removeContentTypeParser('text/plain');

  app.decorateRequest('tenant', null);
  app.decorateRequest('gateway', null);

  registerLifecycleHooks(app, deps);
  registerErrorHandling(app, deps);
  return app;
}

/**
 * Builds the HTTP application from fully constructed dependencies. No side effects: it neither
 * listens nor reads the environment, so tests drive it with `inject`. Plugins load lazily on the
 * first `inject`, `listen` or `ready` call.
 *
 * When `server.adminPort` is set, the operational routes are not served here but by
 * `buildAdminApp`.
 */
export function buildApp(deps: GatewayDeps): FastifyInstance {
  const app = createServer(deps);
  // After the shutdown delay the listener is closed; a request that still arrives on an open
  // keep-alive connection is not started, so the client can retry it elsewhere at no cost.
  app.addHook('onRequest', (_request, _reply, done) => {
    if (!deps.lifecycle.draining) {
      done();
      return;
    }
    done(
      new GatewayError('shutting_down', 'This replica is shutting down; retry the request.', {
        headers: { connection: 'close' },
      }),
    );
  });
  if (deps.config.server.adminPort === undefined) {
    void app.register(operationalRoutes(deps));
  }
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

/** The operational listener for `server.adminPort`: probes and metrics only. */
export function buildAdminApp(deps: GatewayDeps): FastifyInstance {
  const app = createServer(deps);
  void app.register(operationalRoutes(deps));
  return app;
}
