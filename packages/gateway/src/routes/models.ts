import type { FastifyInstance } from 'fastify';
import type { GatewayDeps } from '../container.js';
import { GatewayError } from '../errors.js';

export function modelsRoute(deps: GatewayDeps) {
  // Aliases come from config, so a stable creation time is the process start.
  const created = Math.floor(deps.clock.now() / 1000);
  return (app: FastifyInstance, _options: unknown, done: () => void): void => {
    app.get('/models', (request, reply) => {
      const tenant = request.tenant;
      if (!tenant) {
        return reply.send(new GatewayError('invalid_api_key', 'Missing or invalid API key.'));
      }
      return reply.send({
        object: 'list',
        data: tenant.allowedModels.map((alias) => ({
          id: alias,
          object: 'model',
          created,
          owned_by: 'genai-gateway',
        })),
      });
    });
    done();
  };
}
