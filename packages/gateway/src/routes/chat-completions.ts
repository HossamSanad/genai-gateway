import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { GatewayDeps } from '../container.js';
import type { ChatChunk, Tenant, Usage } from '../domain/index.js';
import { GatewayError } from '../errors.js';
import type { PipelineContext } from '../pipeline/index.js';
import type { RouteMetadata } from '../routing/index.js';
import { ClientDisconnectedError, toGatewayError } from './error-handler.js';
import {
  SSE_DONE,
  chatCompletionRequestSchema,
  sseEvent,
  toChatCompletion,
  toChatRequest,
  toChunk,
  type CompletionIdentity,
} from './openai-format.js';
import { requestContext, type RequestContext } from './request-context.js';

const UNKNOWN = 'none';
const CLIENT_DISCONNECTED = 'client_disconnected';

function formatIssuePath(path: readonly PropertyKey[]): string {
  return path
    .map((key) => (typeof key === 'number' ? `[${key}]` : `.${String(key)}`))
    .join('')
    .replace(/^\./, '');
}

function parseBody(body: unknown) {
  const result = chatCompletionRequestSchema.safeParse(body ?? {});
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => {
        const path = formatIssuePath(issue.path);
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join('; ');
    throw new GatewayError('validation_failed', `Invalid request body: ${details}`);
  }
  return result.data;
}

function authorizeModel(deps: GatewayDeps, tenant: Tenant, alias: string): void {
  if (tenant.allowedModels.includes(alias)) return;
  if (deps.router.hasAlias(alias)) {
    throw new GatewayError('model_not_allowed', `This API key may not use model "${alias}".`);
  }
  throw new GatewayError('model_not_found', `Model "${alias}" does not exist.`);
}

async function enforceLimits(
  deps: GatewayDeps,
  tenant: Tenant,
  reply: FastifyReply,
): Promise<void> {
  const rate = await deps.rateLimiter.consume(tenant.id, tenant.rateLimit.requestsPerMinute);
  void reply.headers({
    'x-ratelimit-limit': String(rate.limit),
    'x-ratelimit-remaining': String(rate.remaining),
    'x-ratelimit-reset': String(Math.ceil(rate.resetMs / 1000)),
  });
  if (!rate.allowed) {
    deps.metrics.countRateLimited({ tenant: tenant.id, reason: 'rate_limit' });
    throw new GatewayError('rate_limit_exceeded', 'Rate limit exceeded. Retry later.', {
      headers: { 'retry-after': String(Math.max(1, Math.ceil(rate.retryAfterMs / 1000))) },
    });
  }

  const quota = await deps.quotaStore.check(tenant.id, tenant.quota.tokensPerDay);
  if (!quota.allowed) {
    deps.metrics.countRateLimited({ tenant: tenant.id, reason: 'quota' });
    const retryAfter = Math.max(1, Math.ceil((quota.resetAt - deps.clock.now()) / 1000));
    throw new GatewayError('quota_exceeded', 'Daily token quota exhausted.', {
      headers: { 'retry-after': String(retryAfter) },
    });
  }
}

function setRoutingHeaders(reply: FastifyReply, meta: RouteMetadata): void {
  void reply.headers({
    'x-gateway-provider': meta.providerId,
    'x-gateway-upstream-model': meta.upstreamModel,
    'x-gateway-attempts': String(meta.attempts),
  });
}

/** Aborts when the client closes the connection before the response has been fully written. */
function abortOnDisconnect(request: FastifyRequest, reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  // The client may already have gone while the request was being prepared.
  if (request.raw.socket.destroyed) {
    controller.abort(new ClientDisconnectedError());
    return controller.signal;
  }
  reply.raw.once('close', () => {
    if (!reply.raw.writableFinished) controller.abort(new ClientDisconnectedError());
  });
  return controller.signal;
}

/** Everything one chat-completion exchange needs, threaded through the steps below. */
interface Exchange {
  deps: GatewayDeps;
  request: FastifyRequest;
  reply: FastifyReply;
  tenant: Tenant;
  ctx: RequestContext;
  /** Metric labels, filled in as they become known. */
  labels: { tenant: string; model: string; provider: string };
}

export function chatCompletionsRoute(deps: GatewayDeps) {
  return (app: FastifyInstance, _options: unknown, done: () => void): void => {
    app.post('/chat/completions', async (request, reply) => {
      const tenant = request.tenant;
      if (!tenant) throw new GatewayError('invalid_api_key', 'Missing or invalid API key.');
      const ctx = requestContext(request);
      const exchange: Exchange = {
        deps,
        request,
        reply,
        tenant,
        ctx,
        labels: { tenant: tenant.id, model: UNKNOWN, provider: UNKNOWN },
      };
      try {
        return await deps.tracer.withActiveSpan(ctx.span, () => handle(exchange));
      } catch (error) {
        const outcome =
          error instanceof ClientDisconnectedError
            ? CLIENT_DISCONNECTED
            : toGatewayError(error, deps.config.server.bodyLimitBytes).code;
        deps.metrics.countChatRequest({ ...exchange.labels, outcome });
        throw error;
      }
    });
    done();
  };
}

async function handle(exchange: Exchange): Promise<unknown> {
  const { deps, request, reply, tenant, ctx, labels } = exchange;
  const body = parseBody(request.body);
  const alias = body.model;
  authorizeModel(deps, tenant, alias);
  ctx.model = labels.model = alias;
  await enforceLimits(deps, tenant, reply);

  const { request: chatRequest, template } = toChatRequest(body);
  const pipelineCtx: PipelineContext = {
    tenant,
    requestId: request.id,
    state: new Map(),
    ...(template ? { template } : {}),
  };
  const prepared = await deps.pipeline.processRequest(chatRequest, pipelineCtx);
  const callCtx = { signal: abortOnDisconnect(request, reply), requestId: request.id };
  const identity: CompletionIdentity = {
    id: `chatcmpl-${request.id}`,
    created: Math.floor(deps.clock.now() / 1000),
    model: alias,
  };

  if (body.stream === true) {
    const routed = await deps.router.chatStream(alias, prepared, callCtx);
    setRoutingHeaders(reply, routed);
    ctx.provider = labels.provider = routed.providerId;
    deps.metrics.observeTimeToFirstToken(
      { model: alias, provider: routed.providerId },
      (deps.clock.now() - ctx.startedAt) / 1000,
    );
    const chunks = deps.pipeline.processStream(routed.result, pipelineCtx);
    const events = streamEvents(exchange, identity, chunks, callCtx.signal);
    return reply
      .header('content-type', 'text/event-stream; charset=utf-8')
      .header('cache-control', 'no-cache')
      .header('x-accel-buffering', 'no')
      .send(Readable.from(events, { objectMode: false }));
  }

  const routed = await deps.router.chat(alias, prepared, callCtx);
  setRoutingHeaders(reply, routed);
  ctx.provider = labels.provider = routed.providerId;
  const response = await deps.pipeline.processResponse(routed.result, pipelineCtx);
  await recordUsage(exchange, response.usage);
  deps.metrics.countChatRequest({ ...labels, outcome: 'success' });
  return toChatCompletion(identity, response);
}

/** Charges the quota with actual usage and emits token metrics. */
async function recordUsage({ deps, tenant, ctx, labels }: Exchange, usage: Usage): Promise<void> {
  ctx.usage = usage;
  deps.metrics.countTokens(labels, usage);
  await deps.quotaStore.charge(tenant.id, usage.totalTokens);
}

/**
 * Serialises chunks as SSE. Headers are already sent when this runs, so a failure becomes an SSE
 * event carrying the error envelope, and the stream ends without `[DONE]`.
 */
async function* streamEvents(
  exchange: Exchange,
  identity: CompletionIdentity,
  chunks: AsyncIterable<ChatChunk>,
  clientSignal: AbortSignal,
): AsyncGenerator<string> {
  const { deps, request, labels } = exchange;
  const state = { counted: false };
  const countOutcome = (outcome: string): void => {
    if (state.counted) return;
    state.counted = true;
    deps.metrics.countChatRequest({ ...labels, outcome });
  };
  let first = true;
  try {
    for await (const chunk of chunks) {
      // OpenAI sends the role once, in the first chunk.
      const role = first ? ({ role: 'assistant' } as const) : {};
      first = false;
      if (chunk.type === 'delta') {
        yield sseEvent(toChunk(identity, { ...role, content: chunk.content }));
        continue;
      }
      await recordUsage(exchange, chunk.usage);
      countOutcome('success');
      yield sseEvent(toChunk(identity, role, chunk));
      yield SSE_DONE;
      return;
    }
    throw new GatewayError('upstream_error', 'The upstream stream ended without completing.');
  } catch (error) {
    if (clientSignal.aborted) return;
    const gatewayError = toGatewayError(error, deps.config.server.bodyLimitBytes);
    countOutcome(gatewayError.code);
    const cause = gatewayError.cause;
    request.log.warn(
      {
        code: gatewayError.code,
        err: cause instanceof Error ? cause : undefined,
        upstreamFailures: Array.isArray(cause) ? cause : undefined,
      },
      'stream terminated with an error',
    );
    yield sseEvent(gatewayError.toEnvelope(request.id));
  } finally {
    // Reached without an outcome only when the client went away (abort or stream destroyed).
    if (!state.counted) {
      countOutcome(CLIENT_DISCONNECTED);
      request.log.info('client disconnected during stream');
    }
  }
}
