import type { FastifyInstance } from 'fastify';
import type { GatewayDeps } from '../container.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** `false` for routes that get no trace span (probes and scrapes would only add noise). */
    traced?: boolean;
    /**
     * `true` for probes and `/metrics`: they are not counted as requests in flight, so a scrape
     * does not report itself and the shutdown drain does not wait for them.
     */
    operational?: boolean;
  }
}

/**
 * Unauthenticated probes and metrics, intended for the cluster network only. With
 * `server.adminPort` they are served on a separate listener.
 */
export function operationalRoutes(deps: GatewayDeps) {
  const config = { traced: false, operational: true };
  return (app: FastifyInstance, _options: unknown, done: () => void): void => {
    app.get('/healthz', { config }, (_request, reply) => reply.send({ status: 'ok' }));

    // Readiness does not follow the limit store's live health (see the readiness check in
    // container.ts); its state is reported here for operators.
    app.get('/readyz', { config }, (_request, reply) => {
      const report = deps.readiness.report();
      return reply.code(report.status === 'ready' ? 200 : 503).send(report);
    });

    app.get('/metrics', { config }, async (_request, reply) => {
      const body = await deps.metrics.render();
      return reply.type(deps.metrics.contentType).send(body);
    });
    done();
  };
}
