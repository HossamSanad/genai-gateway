import type { FastifyRequest } from 'fastify';
import type { FinishReason, Usage } from '../domain/index.js';
import type { GatewayError } from '../errors.js';
import type { Span } from '../observability/index.js';

/** Per-request facts collected along the lifecycle for the access log, metrics and spans. */
export interface RequestContext {
  startedAt: number;
  span: Span;
  /** Counted in `gateway_http_requests_in_flight` (every route except probes and scrapes). */
  countedInFlight: boolean;
  /** Model alias, once it has been authorized (never an unknown, client-chosen string). */
  model?: string;
  provider?: string;
  upstreamModel?: string;
  usage?: Usage;
  /** True when `usage` is the gateway's estimate because the provider's report never arrived. */
  usageEstimated?: boolean;
  finishReason?: FinishReason;
  /** Tool calls the upstream generated (a count only; names and arguments are client data). */
  toolCalls?: number;
  /** The error the request failed with, also when it failed after a stream had started. */
  error?: GatewayError;
  /**
   * Resolves once the route has finished its accounting (quota settlement, usage). A client that
   * disconnects closes the socket before that, so the access log waits for it.
   */
  accounted?: Promise<void>;
  /** Set once the access log and HTTP metrics for this request have been written. */
  completed: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the first `onRequest` hook; `null` only if the request failed before routing. */
    gateway: RequestContext | null;
  }
}

export function requestContext(request: FastifyRequest): RequestContext {
  if (!request.gateway) {
    throw new Error('request context is not initialised');
  }
  return request.gateway;
}
