import type { FastifyInstance } from 'fastify';
import type { GatewayDeps } from '../container.js';

/** Unauthenticated probes and metrics, intended for the cluster network only. */
export function operationalRoutes(deps: GatewayDeps) {
  return (app: FastifyInstance, _options: unknown, done: () => void): void => {
    app.get('/healthz', (_request, reply) => reply.send({ status: 'ok' }));

    app.get('/readyz', (_request, reply) => {
      if (!deps.readiness.ready) {
        return reply.code(503).send({ status: 'shutting_down' });
      }
      return reply.send({ status: 'ready' });
    });

    app.get('/metrics', async (_request, reply) => {
      const body = await deps.metrics.render();
      return reply.type(deps.metrics.contentType).send(body);
    });
    done();
  };
}
