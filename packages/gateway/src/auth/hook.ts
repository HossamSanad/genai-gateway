import type { onRequestHookHandler } from 'fastify';
import type { Tenant } from '../domain/index.js';
import { GatewayError } from '../errors.js';
import { parseBearerToken, type ApiKeyAuthenticator } from './api-key.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** The authenticated tenant; set by the auth hook on `/v1/*`, `null` elsewhere. */
    tenant: Tenant | null;
  }
}

/**
 * Authenticates in `onRequest`, before the body is read or validated, so unauthenticated
 * callers get `401` and never cost a body parse.
 */
export function createAuthHook(authenticator: ApiKeyAuthenticator): onRequestHookHandler {
  return (request, _reply, done) => {
    // Node keeps only the first of repeated Authorization headers; a proxy in front may use the
    // last. Rather than guess which one the client meant, a repeated header is rejected.
    const apiKey =
      countHeader(request.raw.rawHeaders, 'authorization') > 1
        ? undefined
        : parseBearerToken(request.headers.authorization);
    const tenant = apiKey === undefined ? undefined : authenticator.authenticate(apiKey);
    if (!tenant) {
      done(new GatewayError('invalid_api_key', 'Missing or invalid API key.'));
      return;
    }
    request.tenant = tenant;
    done();
  };
}

function countHeader(rawHeaders: readonly string[], name: string): number {
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === name) count += 1;
  }
  return count;
}
