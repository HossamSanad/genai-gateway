import { afterEach, describe, expect, it } from 'vitest';
import type { ErrorEnvelope } from '../../src/errors.js';
import { LIMITED_KEY, auth, createTestGateway, type TestGateway } from '../helpers/fixtures.js';

let gateway: TestGateway;

afterEach(async () => {
  await gateway.app.close();
});

describe('GET /v1/models', () => {
  it('lists the aliases the calling tenant may use', async () => {
    gateway = createTestGateway();
    const res = await gateway.app.inject({ url: '/v1/models', headers: auth(LIMITED_KEY) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      object: 'list',
      data: [
        {
          id: 'default',
          object: 'model',
          created: Math.floor(gateway.clock.now() / 1000),
          owned_by: 'genai-gateway',
        },
      ],
    });
  });

  it('requires authentication', async () => {
    gateway = createTestGateway();
    const res = await gateway.app.inject({ url: '/v1/models' });
    expect(res.statusCode).toBe(401);
    expect(res.json<ErrorEnvelope>().error.code).toBe('invalid_api_key');
  });
});

describe('operational routes', () => {
  it('serves liveness and readiness without authentication', async () => {
    gateway = createTestGateway();
    const health = await gateway.app.inject({ url: '/healthz' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: 'ok' });
    const ready = await gateway.app.inject({ url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ready', checks: {} });
  });

  it('reports not ready from the stop signal on, but stays live and keeps serving', async () => {
    gateway = createTestGateway();
    gateway.deps.lifecycle.beginShutdown();
    const ready = await gateway.app.inject({ url: '/readyz' });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({ status: 'shutting_down', checks: {} });
    expect((await gateway.app.inject({ url: '/healthz' })).statusCode).toBe(200);
    const models = await gateway.app.inject({ url: '/v1/models', headers: auth() });
    expect(models.statusCode).toBe(200);
    // Keep-alive clients are moved off this replica.
    expect(models.headers.connection).toBe('close');
  });

  it('refuses requests with shutting_down once the listener drains', async () => {
    gateway = createTestGateway();
    gateway.deps.lifecycle.beginShutdown();
    gateway.deps.lifecycle.beginDrain();
    const res = await gateway.app.inject({
      url: '/v1/models',
      headers: { ...auth(), 'x-request-id': 'drain-1' },
    });
    expect(res.statusCode).toBe(503);
    expect(res.headers.connection).toBe('close');
    expect(res.headers['x-request-id']).toBe('drain-1');
    expect(res.json()).toEqual({
      error: {
        type: 'api_error',
        code: 'shutting_down',
        message: 'This replica is shutting down; retry the request.',
        request_id: 'drain-1',
      },
    });
    expect(gateway.logs.find((l) => l.msg === 'request refused')).toMatchObject({
      code: 'shutting_down',
    });
  });

  it('exposes Prometheus metrics, labelled by route template', async () => {
    gateway = createTestGateway();
    await gateway.app.inject({ url: '/v1/models', headers: auth() });
    await gateway.app.inject({ url: '/no/such/route' });
    const res = await gateway.app.inject({ url: '/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.body).toContain(
      'gateway_http_requests_total{route="/v1/models",method="GET",status="200"} 1',
    );
    expect(res.body).toContain(
      'gateway_http_requests_total{route="unmatched",method="GET",status="404"} 1',
    );
    expect(res.body).toContain('# TYPE gateway_circuit_state gauge');
  });

  it('sets x-request-id and security headers on every response', async () => {
    gateway = createTestGateway();
    for (const url of ['/healthz', '/metrics', '/v1/models', '/missing']) {
      const res = await gateway.app.inject({ url });
      expect(res.headers['x-request-id'], url).toBeDefined();
      expect(res.headers['x-content-type-options'], url).toBe('nosniff');
      expect(res.headers['x-frame-options'], url).toBe('DENY');
    }
  });
});

describe('unknown routes', () => {
  it.each([
    ['GET', '/nope'],
    ['POST', '/v1/nope'],
    ['DELETE', '/v1/chat/completions'],
  ] as const)('%s %s returns the not_found envelope', async (method, url) => {
    gateway = createTestGateway();
    const res = await gateway.app.inject({ method, url });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: {
        type: 'invalid_request_error',
        code: 'not_found',
        message: `Route ${method} ${url} does not exist.`,
        request_id: res.headers['x-request-id'],
      },
    });
  });
});
