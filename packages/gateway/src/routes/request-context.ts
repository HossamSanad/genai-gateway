import type { FastifyRequest } from 'fastify';
import type { Usage } from '../domain/index.js';
import type { Span } from '../observability/index.js';

/** Per-request facts collected along the lifecycle for the access log, metrics and spans. */
export interface RequestContext {
  startedAt: number;
  span: Span;
  model?: string;
  provider?: string;
  usage?: Usage;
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
