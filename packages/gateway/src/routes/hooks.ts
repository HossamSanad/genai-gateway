import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { GatewayDeps } from '../container.js';
import { CLIENT_CLOSED_STATUS } from './error-handler.js';
import './request-context.js';

const INBOUND_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Reuses a well-formed inbound `x-request-id` (for cross-service correlation), else a UUID. */
export function generateRequestId(req: IncomingMessage): string {
  const inbound = req.headers['x-request-id'];
  return typeof inbound === 'string' && INBOUND_REQUEST_ID.test(inbound) ? inbound : randomUUID();
}

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'cache-control': 'no-store',
};

/** Label for metrics: the route template, never the raw URL, to bound cardinality. */
export function routeLabel(request: FastifyRequest): string {
  return request.routeOptions.url ?? 'unmatched';
}

/**
 * Cross-cutting per-request behaviour: request id and security headers, the root span, and on
 * completion the access-log line and HTTP metrics. Completion is either the response finishing
 * (`onResponse`) or the client closing the connection first, which Fastify's `onResponse` does not
 * report; the latter is recorded with status 499.
 */
export function registerLifecycleHooks(app: FastifyInstance, deps: GatewayDeps): void {
  const complete = (request: FastifyRequest, status: number): void => {
    const ctx = request.gateway;
    if (!ctx || ctx.completed) return;
    ctx.completed = true;
    const durationMs = deps.clock.now() - ctx.startedAt;

    deps.metrics.observeHttpRequest(
      { route: routeLabel(request), method: request.method, status },
      durationMs / 1000,
    );

    ctx.span.setAttributes({
      'http.response.status_code': status,
      'gateway.tenant.id': request.tenant?.id,
      'gen_ai.request.model': ctx.model,
      'gen_ai.system': ctx.provider,
      'gen_ai.usage.input_tokens': ctx.usage?.promptTokens,
      'gen_ai.usage.output_tokens': ctx.usage?.completionTokens,
    });
    ctx.span.end();

    // The one access-log line per request. Never add message content here.
    request.log.info(
      {
        tenantId: request.tenant?.id,
        method: request.method,
        route: routeLabel(request),
        model: ctx.model,
        provider: ctx.provider,
        status,
        durationMs,
        promptTokens: ctx.usage?.promptTokens,
        completionTokens: ctx.usage?.completionTokens,
      },
      'request completed',
    );
  };

  app.addHook('onRequest', (request, reply, done) => {
    request.gateway = {
      startedAt: deps.clock.now(),
      span: deps.tracer.startSpan('http.request', {
        'http.request.method': request.method,
        'http.route': routeLabel(request),
        'gateway.request_id': request.id,
      }),
      completed: false,
    };
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) complete(request, CLIENT_CLOSED_STATUS);
    });
    void reply.headers({ ...SECURITY_HEADERS, 'x-request-id': request.id });
    done();
  });

  app.addHook('onResponse', (request, reply, done) => {
    complete(request, reply.statusCode);
    done();
  });
}
