import { describe, expect, it } from 'vitest';
import {
  ERROR_CODES,
  GatewayError,
  UpstreamError,
  internalError,
  upstreamKindForStatus,
} from '../../src/errors.js';

describe('error codes', () => {
  it('map to the HTTP statuses in the architecture contract', () => {
    const statuses = Object.fromEntries(
      Object.entries(ERROR_CODES).map(([code, { status }]) => [code, status]),
    );
    expect(statuses).toEqual({
      validation_failed: 400,
      template_error: 400,
      content_filtered: 400,
      invalid_api_key: 401,
      model_not_allowed: 403,
      model_not_found: 404,
      not_found: 404,
      payload_too_large: 413,
      rate_limit_exceeded: 429,
      quota_exceeded: 429,
      upstream_error: 502,
      upstream_unavailable: 503,
      upstream_timeout: 504,
      limits_unavailable: 503,
      shutting_down: 503,
      internal_error: 500,
    });
  });
});

describe('GatewayError', () => {
  it('produces the error envelope', () => {
    const error = new GatewayError('model_not_found', 'Model "x" does not exist.');
    expect(error.status).toBe(404);
    expect(error.toEnvelope('req-1')).toEqual({
      error: {
        type: 'invalid_request_error',
        code: 'model_not_found',
        message: 'Model "x" does not exist.',
        request_id: 'req-1',
      },
    });
  });

  it('carries extra headers and a cause', () => {
    const cause = new Error('detail');
    const error = new GatewayError('rate_limit_exceeded', 'slow down', {
      headers: { 'retry-after': '3' },
      cause,
    });
    expect(error.headers).toEqual({ 'retry-after': '3' });
    expect(error.cause).toBe(cause);
    expect(error.type).toBe('rate_limit_error');
  });

  it('internalError hides the cause behind a generic message', () => {
    const error = internalError(new Error('database password is hunter2'));
    expect(error.code).toBe('internal_error');
    expect(error.message).toBe('An internal error occurred.');
    expect(error.toEnvelope('r').error.type).toBe('api_error');
  });
});

describe('UpstreamError', () => {
  it.each([
    ['timeout', true, true, true],
    ['network', true, true, true],
    ['rate_limited', true, true, true],
    ['server', true, true, true],
    ['auth', false, true, true],
    ['not_found', false, true, true],
    ['client', false, false, false],
  ] as const)(
    'kind %s: retryable=%s, fallbackEligible=%s, countsAgainstTarget=%s',
    (kind, retryable, fallbackEligible, countsAgainstTarget) => {
      const error = new UpstreamError(kind, 'x');
      expect(error.retryable).toBe(retryable);
      expect(error.fallbackEligible).toBe(fallbackEligible);
      expect(error.countsAgainstTarget).toBe(countsAgainstTarget);
    },
  );

  it('keeps status and retry-after', () => {
    const error = new UpstreamError('rate_limited', 'x', { status: 429, retryAfterMs: 2000 });
    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(2000);
  });

  it.each([
    [408, 'timeout'],
    [429, 'rate_limited'],
    [500, 'server'],
    [503, 'server'],
    [400, 'client'],
    [401, 'auth'],
    [403, 'auth'],
    [404, 'not_found'],
    [409, 'client'],
    [422, 'client'],
  ] as const)('status %i maps to %s', (status, kind) => {
    expect(upstreamKindForStatus(status)).toBe(kind);
  });
});
