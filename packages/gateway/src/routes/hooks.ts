import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { GatewayDeps } from '../container.js';
import { NoopTracer } from '../observability/index.js';
import { CLIENT_CLOSED_STATUS } from './error-handler.js';
import type { RequestContext } from './request-context.js';

const INBOUND_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Reuses a well-formed inbound `x-request-id` (for cross-service correlation), else a UUID. */
export function generateRequestId(req: IncomingMessage): string {
  const inbound = req.headers['x-request-id'];
  return typeof inbound === 'string' && INBOUND_REQUEST_ID.test(inbound) ? inbound : randomUUID();
}

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'cache-control': 'no-store',
  // Only honoured over HTTPS, i.e. behind the TLS-terminating proxy the gateway is deployed with.
  'strict-transport-security': 'max-age=31536000',
  'cross-origin-resource-policy': 'same-origin',
};

/** Label for metrics: the route template, never the raw URL, to bound cardinality. */
export function routeLabel(request: FastifyRequest): string {
  return request.routeOptions.url ?? 'unmatched';
}

const KNOWN_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/**
 * Label for metrics and spans: Node accepts a few dozen HTTP methods (WebDAV and others), so
 * anything uncommon collapses to `_OTHER`, as in the OpenTelemetry HTTP conventions.
 */
export function methodLabel(method: string): string {
  return KNOWN_METHODS.has(method) ? method : '_OTHER';
}

const noTracing = new NoopTracer();

/** Longest wait, after a client disconnect, for the route to record usage before logging. */
const ACCOUNTING_WAIT_MS = 5_000;

function spanAttributes(request: FastifyRequest, ctx: RequestContext, status: number) {
  return {
    'http.response.status_code': status,
    'tenant.id': request.tenant?.id,
    ...(ctx.model === undefined
      ? {}
      : {
          'gen_ai.operation.name': 'chat',
          'gen_ai.request.model': ctx.model,
          'gen_ai.response.model': ctx.upstreamModel,
          'gen_ai.provider.name': ctx.provider,
          'gen_ai.usage.input_tokens': ctx.usage?.promptTokens,
          'gen_ai.usage.output_tokens': ctx.usage?.completionTokens,
          'gen_ai.response.finish_reasons':
            ctx.finishReason === undefined ? undefined : [ctx.finishReason],
          'gateway.response.tool_calls': ctx.toolCalls,
          'gateway.usage.estimated': ctx.usageEstimated,
        }),
  };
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
    if (ctx.countedInFlight) {
      deps.metrics.adjustRequestsInFlight(-1);
      deps.lifecycle.requestFinished();
    }
    const durationMs = deps.clock.now() - ctx.startedAt;

    deps.metrics.observeHttpRequest(
      { route: routeLabel(request), method: methodLabel(request.method), status },
      durationMs / 1000,
    );

    ctx.span.setAttributes(spanAttributes(request, ctx, status));
    // Server spans are failed by 5xx outcomes only (OpenTelemetry HTTP conventions); a 4xx is the
    // client's error and is recorded as `error.type` without failing the span.
    if (ctx.error && ctx.error.status >= 500) {
      ctx.span.recordError(ctx.error);
    } else if (ctx.error) {
      ctx.span.setAttributes({ 'error.type': ctx.error.code });
    } else if (status === CLIENT_CLOSED_STATUS) {
      ctx.span.setAttributes({ 'error.type': 'client_disconnected' });
    }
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
        errorCode: ctx.error?.code,
        durationMs,
        promptTokens: ctx.usage?.promptTokens,
        completionTokens: ctx.usage?.completionTokens,
        usageEstimated: ctx.usageEstimated,
        toolCalls: ctx.toolCalls,
        traceId: ctx.span.traceId,
      },
      'request completed',
    );
  };

  app.addHook('onRequest', (request, reply, done) => {
    const tracer = request.routeOptions.config.traced === false ? noTracing : deps.tracer;
    const route = routeLabel(request);
    const method = methodLabel(request.method);
    const span = tracer.startSpan(
      route === 'unmatched' ? method : `${method} ${route}`,
      {
        'http.request.method': method,
        'http.route': route === 'unmatched' ? undefined : route,
        'gateway.request_id': request.id,
      },
      { kind: 'server', incoming: request.headers },
    );
    const countedInFlight = request.routeOptions.config.operational !== true;
    request.gateway = { startedAt: deps.clock.now(), span, countedInFlight, completed: false };
    if (countedInFlight) {
      deps.metrics.adjustRequestsInFlight(1);
      deps.lifecycle.requestStarted();
    }
    reply.raw.once('close', () => {
      if (reply.raw.writableFinished) return;
      const accounted = request.gateway?.accounted;
      if (!accounted) {
        complete(request, CLIENT_CLOSED_STATUS);
        return;
      }
      // Bounded, so a provider that ignores the abort cannot suppress the log line forever.
      let cancel = (): void => undefined;
      const timeout = new Promise<void>((resolve) => {
        cancel = deps.clock.setTimeout(resolve, ACCOUNTING_WAIT_MS);
      });
      void Promise.race([accounted, timeout]).then(() => {
        cancel();
        complete(request, CLIENT_CLOSED_STATUS);
      });
    });
    void reply.headers({
      ...SECURITY_HEADERS,
      'x-request-id': request.id,
      ...(span.traceId === undefined ? {} : { 'x-trace-id': span.traceId }),
    });
    done();
  });

  app.addHook('onResponse', (request, reply, done) => {
    complete(request, reply.statusCode);
    done();
  });

  registerDrainHooks(app, deps);
}

/**
 * Connection handling during shutdown (see `ServerLifecycle`). From the stop signal on, every
 * response that has not started yet carries `connection: close`, so keep-alive clients move to
 * another replica. Once the listener is closed, a connection whose response had already started
 * (a stream begun before the signal) would otherwise stay open as an idle keep-alive connection
 * until `keepAliveTimeoutMs`, holding the drain open; it is closed as soon as it becomes idle.
 */
function registerDrainHooks(app: FastifyInstance, deps: GatewayDeps): void {
  app.addHook('onSend', (_request, reply, payload, done) => {
    if (deps.lifecycle.stopping && !reply.raw.headersSent) void reply.header('connection', 'close');
    done(null, payload);
  });

  app.addHook('onResponse', (_request, _reply, done) => {
    // `listening` is false only on the listener being drained, not on the admin listener.
    if (deps.lifecycle.draining && !app.server.listening) {
      setImmediate(() => {
        app.server.closeIdleConnections();
      });
    }
    done();
  });
}
