import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { GatewayDeps } from '../container.js';
import {
  makeUsage,
  type ChatChunk,
  type ChatRequest,
  type Tenant,
  type Usage,
} from '../domain/index.js';
import { GatewayError } from '../errors.js';
import type { QuotaReservation } from '../limits/index.js';
import type { PipelineContext } from '../pipeline/index.js';
import { CompletionCounter, estimatePromptTokens, estimateTokens } from '../providers/index.js';
import type { RouteMetadata } from '../routing/index.js';
import { ClientDisconnectedError, toGatewayError } from './error-handler.js';
import {
  SSE_DONE,
  chatCompletionRequestSchema,
  sseEvent,
  toChatCompletion,
  toChatRequest,
  toChunk,
  toWireToolCallDelta,
  type ChatCompletionRequest,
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

/**
 * Upper-bound estimate of the request's size, reserved against the quota at admission: prompt
 * tokens of the request (templates expanded from config) plus `max_tokens`, or the configured
 * default reservation when the client sets none.
 */
function estimateRequestTokens(
  deps: GatewayDeps,
  body: ChatCompletionRequest,
  request: ChatRequest,
): number {
  let prompt = estimatePromptTokens(request.messages, request.tools);
  if (body.template) {
    const { id, variables } = body.template;
    const messages = deps.config.templates.find((t) => t.id === id)?.messages ?? [];
    prompt +=
      estimatePromptTokens(messages) +
      Object.values(variables).reduce((sum, value) => sum + estimateTokens(value), 0);
  }
  return prompt + (body.max_tokens ?? deps.config.limits.quotaReserveCompletionTokens);
}

async function enforceLimits(exchange: Exchange, estimatedTokens: number): Promise<void> {
  const { deps, tenant, reply } = exchange;
  const rate = await deps.rateLimiter.consume(tenant.id, tenant.rateLimit.requestsPerMinute);
  // Admitted without a store (fail-open): there are no real numbers to report.
  if (!rate.degraded) {
    void reply.headers({
      'x-ratelimit-limit': String(rate.limit),
      'x-ratelimit-remaining': String(rate.remaining),
      'x-ratelimit-reset': String(Math.ceil(rate.resetMs / 1000)),
    });
  }
  if (!rate.allowed) {
    deps.metrics.countRateLimited({ tenant: tenant.id, reason: 'rate_limit' });
    throw new GatewayError('rate_limit_exceeded', 'Rate limit exceeded. Retry later.', {
      headers: { 'retry-after': String(Math.max(1, Math.ceil(rate.retryAfterMs / 1000))) },
    });
  }

  const quota = await deps.quotaStore.reserve(
    tenant.id,
    tenant.quota.tokensPerDay,
    estimatedTokens,
  );
  if (!quota.allowed) {
    deps.metrics.countRateLimited({ tenant: tenant.id, reason: 'quota' });
    const retryAfter = Math.max(1, Math.ceil((quota.resetAt - deps.clock.now()) / 1000));
    throw new GatewayError('quota_exceeded', 'Daily token quota exhausted.', {
      headers: { 'retry-after': String(retryAfter) },
    });
  }
  exchange.quota.reservation = quota.reservation;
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

/** A request's quota reservation and what is known about its usage, until it is settled. */
interface QuotaAccount {
  reservation?: QuotaReservation;
  /** Set once the request has been handed to the router: from then on the upstream may bill. */
  upstreamCalled: boolean;
  /** Estimated prompt tokens of the request as sent upstream. */
  promptTokens: number;
  /**
   * Estimated tokens of the completion content the upstream has produced so far (streaming),
   * counted incrementally so that the streamed text itself is never retained.
   */
  streamed: CompletionCounter;
  /** Usage reported by the upstream's final stream chunk, once it has arrived. */
  upstreamUsage?: Usage;
  settled: boolean;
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
  quota: QuotaAccount;
  /** The response is an SSE stream, which settles the quota itself when it ends. */
  streaming: boolean;
  streamStarted: boolean;
  /** Resolves `ctx.accounted`: called once the quota is settled and usage recorded. */
  accounted: () => void;
}

export function chatCompletionsRoute(deps: GatewayDeps) {
  return (app: FastifyInstance, _options: unknown, done: () => void): void => {
    app.post('/chat/completions', async (request, reply) => {
      const tenant = request.tenant;
      if (!tenant) throw new GatewayError('invalid_api_key', 'Missing or invalid API key.');
      const ctx = requestContext(request);
      let accounted = (): void => undefined;
      ctx.accounted = new Promise<void>((resolve) => {
        accounted = resolve;
      });
      const exchange: Exchange = {
        deps,
        request,
        reply,
        tenant,
        ctx,
        labels: { tenant: tenant.id, model: UNKNOWN, provider: UNKNOWN },
        quota: {
          upstreamCalled: false,
          promptTokens: 0,
          streamed: new CompletionCounter(),
          settled: false,
        },
        streaming: false,
        streamStarted: false,
        accounted,
      };
      try {
        const result = await deps.tracer.withActiveSpan(ctx.span, () => handle(exchange));
        if (!exchange.streaming) await settleQuota(exchange, false);
        return result;
      } catch (error) {
        const disconnected = error instanceof ClientDisconnectedError;
        await settleQuota(exchange, disconnected);
        const outcome = disconnected
          ? CLIENT_DISCONNECTED
          : toGatewayError(error, deps.config.server.bodyLimitBytes).code;
        deps.metrics.countChatRequest({ ...exchange.labels, outcome });
        throw error;
      } finally {
        if (!exchange.streaming) exchange.accounted();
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
  const { request: chatRequest, template } = toChatRequest(body);
  await enforceLimits(exchange, estimateRequestTokens(deps, body, chatRequest));

  const pipelineCtx: PipelineContext = {
    tenant,
    requestId: request.id,
    state: new Map(),
    ...(template ? { template } : {}),
  };
  const prepared = await deps.pipeline.processRequest(chatRequest, pipelineCtx);
  exchange.quota.promptTokens = estimatePromptTokens(prepared.messages, prepared.tools);
  exchange.quota.upstreamCalled = true;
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
    ctx.upstreamModel = routed.upstreamModel;
    // The router returns once the provider's first chunk has arrived.
    deps.metrics.observeTimeToFirstToken(
      { model: alias, provider: routed.providerId, stage: 'upstream' },
      (deps.clock.now() - ctx.startedAt) / 1000,
    );
    const chunks = deps.pipeline.processStream(meterUpstream(exchange, routed.result), pipelineCtx);
    const events = streamEvents(exchange, identity, chunks, callCtx.signal);
    exchange.streaming = true;
    // If the client leaves before the stream's first read, the stream body never runs.
    reply.raw.once('close', () => {
      if (!exchange.streamStarted) void settleQuota(exchange, true).finally(exchange.accounted);
    });
    return reply
      .header('content-type', 'text/event-stream; charset=utf-8')
      .header('cache-control', 'no-cache')
      .header('x-accel-buffering', 'no')
      .send(Readable.from(events, { objectMode: false }));
  }

  const routed = await deps.router.chat(alias, prepared, callCtx);
  setRoutingHeaders(reply, routed);
  ctx.provider = labels.provider = routed.providerId;
  ctx.upstreamModel = routed.upstreamModel;
  // Recorded before the output stage: a response blocked by the output filter was still billed.
  recordUsage(exchange, routed.result.usage);
  recordToolCalls(exchange, routed.result.toolCalls?.length ?? 0);
  const response = await deps.pipeline.processResponse(routed.result, pipelineCtx);
  ctx.finishReason = response.finishReason;
  deps.metrics.countChatRequest({ ...labels, outcome: 'success' });
  return toChatCompletion(identity, response);
}

function recordUsage({ deps, ctx, labels }: Exchange, usage: Usage, estimated = false): void {
  ctx.usage = usage;
  if (estimated) ctx.usageEstimated = true;
  deps.metrics.countTokens(labels, usage);
}

/** Tool calls the upstream generated, counted before the output pipeline like tokens. */
function recordToolCalls({ deps, ctx, labels }: Exchange, count: number): void {
  ctx.toolCalls = (ctx.toolCalls ?? 0) + count;
  if (count > 0) {
    deps.metrics.countToolCalls({ model: labels.model, provider: labels.provider }, count);
  }
}

/**
 * Replaces the request's quota reservation with what the request actually cost, exactly once:
 *
 * - The provider reported usage: charge it.
 * - It did not, but the upstream was called and either content was produced or the client went
 *   away (cutting the call short): charge the estimated prompt plus the content the upstream sent
 *   so far. Without this, disconnecting just before the final chunk would make every stream free.
 * - Otherwise (rejected before the upstream, or the upstream failed without output): charge 0.
 */
async function settleQuota(exchange: Exchange, clientGone: boolean): Promise<void> {
  const { deps, ctx, quota } = exchange;
  if (quota.settled || !quota.reservation) return;
  quota.settled = true;
  if (!ctx.usage && quota.upstreamUsage) {
    recordUsage(exchange, quota.upstreamUsage);
  } else if (!ctx.usage && quota.upstreamCalled && (clientGone || quota.streamed.tokens > 0)) {
    recordUsage(exchange, makeUsage(quota.promptTokens, quota.streamed.tokens), true);
  }
  try {
    await deps.quotaStore.settle(quota.reservation, ctx.usage?.totalTokens ?? 0);
  } catch (error) {
    // The response is already decided; a failed settlement must not change or mask it.
    exchange.request.log.warn({ err: error }, 'quota settlement failed');
  }
}

/**
 * Measures the upstream stream before the pipeline sees it, so that the quota can be charged for
 * everything the upstream generated, including text the output filter held back or blocked.
 */
async function* meterUpstream(
  exchange: Exchange,
  chunks: AsyncIterable<ChatChunk>,
): AsyncGenerator<ChatChunk> {
  const { quota } = exchange;
  for await (const chunk of chunks) {
    switch (chunk.type) {
      case 'delta':
        quota.streamed.addText(chunk.content);
        break;
      case 'tool_call_delta': {
        const before = quota.streamed.toolCalls;
        quota.streamed.addToolCall(chunk);
        recordToolCalls(exchange, quota.streamed.toolCalls - before);
        break;
      }
      case 'done':
        quota.upstreamUsage = chunk.usage;
        break;
    }
    yield chunk;
  }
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
  const { deps, request, labels, ctx, quota } = exchange;
  exchange.streamStarted = true;
  deps.metrics.adjustActiveStreams(1);
  const state = { counted: false, firstContentSent: false };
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
      if (chunk.type !== 'done') {
        if (!state.firstContentSent && (chunk.type === 'tool_call_delta' || chunk.content)) {
          // After the output pipeline: includes the content filter's hold-back.
          state.firstContentSent = true;
          deps.metrics.observeTimeToFirstToken(
            { model: labels.model, provider: labels.provider, stage: 'client' },
            (deps.clock.now() - ctx.startedAt) / 1000,
          );
        }
        const delta =
          chunk.type === 'delta'
            ? { ...role, content: chunk.content }
            : { ...role, tool_calls: [toWireToolCallDelta(chunk)] };
        yield sseEvent(toChunk(identity, delta));
        continue;
      }
      ctx.finishReason = chunk.finishReason;
      // Without the upstream's final usage, the output filter cut the stream short: charge what
      // the upstream generated up to that point, as for a disconnect.
      const usage = quota.upstreamUsage ?? makeUsage(quota.promptTokens, quota.streamed.tokens);
      recordUsage(exchange, usage, quota.upstreamUsage === undefined);
      await settleQuota(exchange, false);
      countOutcome('success');
      yield sseEvent(toChunk(identity, role, { finishReason: chunk.finishReason, usage }));
      yield SSE_DONE;
      return;
    }
    throw new GatewayError('upstream_error', 'The upstream stream ended without completing.');
  } catch (error) {
    if (clientSignal.aborted) return;
    const gatewayError = toGatewayError(error, deps.config.server.bodyLimitBytes);
    ctx.error = gatewayError;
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
    deps.metrics.adjustActiveStreams(-1);
    // Reached without an outcome only when the client went away (abort or stream destroyed).
    const clientGone = !state.counted;
    if (clientGone) {
      countOutcome(CLIENT_DISCONNECTED);
      request.log.info('client disconnected during stream');
    }
    await settleQuota(exchange, clientGone);
    exchange.accounted();
  }
}
