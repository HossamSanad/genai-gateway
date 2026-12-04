import type { FastifyInstance } from 'fastify';
import type { GatewayDeps } from '../container.js';
import { GatewayError, internalError } from '../errors.js';

/** Raised through the request's abort signal when the client goes away mid-request. */
export class ClientDisconnectedError extends Error {
  constructor() {
    super('client disconnected');
    this.name = 'ClientDisconnectedError';
  }
}

/** nginx's "client closed request": recorded in logs and metrics, never seen by a client. */
export const CLIENT_CLOSED_STATUS = 499;

interface FrameworkError {
  code: string;
  statusCode: number;
}

function isFrameworkError(error: unknown): error is FrameworkError {
  if (typeof error !== 'object' || error === null) return false;
  const { code, statusCode } = error as Partial<FrameworkError>;
  return typeof code === 'string' && code.startsWith('FST_') && typeof statusCode === 'number';
}

/**
 * Translates any thrown value into a GatewayError. Framework errors are mapped to fixed messages
 * because some (e.g. JSON syntax errors) quote the request body.
 */
export function toGatewayError(error: unknown, bodyLimitBytes: number): GatewayError {
  if (error instanceof GatewayError) return error;
  if (!isFrameworkError(error)) return internalError(error);

  if (error.statusCode === 413) {
    return new GatewayError(
      'payload_too_large',
      `Request body exceeds the limit of ${bodyLimitBytes} bytes.`,
    );
  }
  switch (error.code) {
    case 'FST_ERR_CTP_INVALID_MEDIA_TYPE':
      return new GatewayError('validation_failed', 'Content-Type must be application/json.');
    case 'FST_ERR_CTP_EMPTY_JSON_BODY':
      return new GatewayError('validation_failed', 'Request body must not be empty.');
    case 'FST_ERR_CTP_INVALID_JSON_BODY':
      return new GatewayError('validation_failed', 'Request body is not valid JSON.');
  }
  if (error.statusCode >= 400 && error.statusCode < 500) {
    return new GatewayError('validation_failed', 'The request is malformed.', { cause: error });
  }
  return internalError(error);
}

export function registerErrorHandling(app: FastifyInstance, deps: GatewayDeps): void {
  app.setNotFoundHandler((request, reply) => {
    return reply.send(
      new GatewayError('not_found', `Route ${request.method} ${request.url} does not exist.`),
    );
  });

  app.setErrorHandler(async (error, request, reply) => {
    if (error instanceof ClientDisconnectedError) {
      request.log.info('client disconnected before the response was sent');
      return reply.code(CLIENT_CLOSED_STATUS).send();
    }

    const gatewayError = toGatewayError(error, deps.config.server.bodyLimitBytes);
    if (request.gateway) request.gateway.error = gatewayError;
    const status = gatewayError.status;
    // `cause` holds the internal detail (original error or upstream failure summaries); it is
    // logged, never sent.
    const cause = gatewayError.cause;
    if (gatewayError.code === 'internal_error') {
      request.log.error({ err: cause instanceof Error ? cause : error }, 'request failed');
    } else if (gatewayError.type === 'upstream_error') {
      request.log.warn(
        { code: gatewayError.code, upstreamFailures: Array.isArray(cause) ? cause : undefined },
        'upstream request failed',
      );
    } else if (status >= 500) {
      // limits_unavailable, shutting_down: refused by the gateway itself, not by an upstream.
      request.log.warn({ code: gatewayError.code }, 'request refused');
    } else {
      request.log.debug({ code: gatewayError.code }, 'request rejected');
    }
    return reply
      .code(status)
      .headers(gatewayError.headers)
      .type('application/json; charset=utf-8')
      .send(gatewayError.toEnvelope(request.id));
  });
}
