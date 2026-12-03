import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAdminApp } from '../../src/app.js';
import { ApiKeyAuthenticator, hashApiKey } from '../../src/auth/index.js';
import type { TenantConfig } from '../../src/config/index.js';
import { SECURITY_HEADERS } from '../../src/routes/hooks.js';
import {
  DEMO_KEY,
  auth,
  createTestGateway,
  rawTestConfig,
  testConfig,
  type TestGateway,
} from '../helpers/fixtures.js';

let gateway: TestGateway | undefined;
const extraApps: FastifyInstance[] = [];

afterEach(async () => {
  await gateway?.app.close();
  await Promise.all(extraApps.splice(0).map((app) => app.close()));
  gateway = undefined;
});

async function listen(raw: Record<string, unknown> = rawTestConfig()): Promise<number> {
  gateway = createTestGateway(testConfig(raw));
  await gateway.app.listen({ host: '127.0.0.1', port: 0 });
  return (gateway.app.server.address() as AddressInfo).port;
}

interface RawExchange {
  response: string;
  /** Milliseconds from connecting until the server closed the connection. */
  closedAfterMs: number;
}

/**
 * Writes `parts` to a raw TCP connection (waiting `gapMs` between them, and stopping once the
 * server has answered) and reads until the server closes it. A reset counts as a close: a client
 * still writing after the server gave up gets ECONNRESET.
 */
function rawRequest(port: number, parts: string[], gapMs = 0): Promise<RawExchange> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const socket = connect(port, '127.0.0.1');
    let response = '';
    const giveUp = setTimeout(() => {
      reject(new Error('server did not close the connection'));
      socket.destroy();
    }, 10_000);
    socket.on('data', (data) => (response += data.toString()));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(giveUp);
      resolve({ response, closedAfterMs: performance.now() - started });
    });
    socket.once('connect', () => {
      void (async () => {
        for (const part of parts) {
          if (socket.destroyed || response.length > 0) return;
          socket.write(part);
          if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
        }
      })();
    });
  });
}

const body = JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'hi' }] });

function chatRequest(headerLines: string[]): string {
  return [
    'POST /v1/chat/completions HTTP/1.1',
    'Host: localhost',
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    ...headerLines,
    '',
    body,
  ].join('\r\n');
}

describe('Authorization header handling', () => {
  it('accepts a single well-formed bearer token (baseline for the cases below)', async () => {
    const port = await listen();
    const { response } = await rawRequest(port, [
      chatRequest([`Authorization: Bearer ${DEMO_KEY}`]),
    ]);
    expect(response).toMatch(/^HTTP\/1\.1 200 /);
  });

  it('rejects a repeated Authorization header, even when both values are valid', async () => {
    const port = await listen();
    for (const second of [DEMO_KEY, 'gk_attacker_controlled']) {
      const { response } = await rawRequest(port, [
        chatRequest([`Authorization: Bearer ${DEMO_KEY}`, `Authorization: Bearer ${second}`]),
      ]);
      expect(response).toMatch(/^HTTP\/1\.1 401 /);
      expect(response).toContain('"code":"invalid_api_key"');
    }
  });

  it.each([
    ['oversized token', `Bearer ${'a'.repeat(300)}`],
    ['valid key followed by junk', `Bearer ${DEMO_KEY} extra`],
    ['quoted token', `Bearer "${DEMO_KEY}"`],
    ['token with a comma', `Bearer ${DEMO_KEY},${DEMO_KEY}`],
    ['empty bearer', 'Bearer '],
  ])('rejects a malformed header: %s', async (_name, value) => {
    gateway = createTestGateway();
    const res = await gateway.app.inject({ url: '/v1/models', headers: { authorization: value } });
    expect(res.statusCode).toBe(401);
  });

  it('costs the same per lookup whether 1 or 20,000 keys are configured', () => {
    const tenant = (id: string, hashes: string[]): TenantConfig => ({
      id,
      name: id,
      apiKeyHashes: hashes,
      allowedModels: ['default'],
      rateLimit: { requestsPerMinute: 1 },
      quota: { tokensPerDay: 1 },
      pipeline: { masking: true, contentFilter: true },
    });
    const small = new ApiKeyAuthenticator([tenant('one', [hashApiKey('gk_known')])]);
    const large = new ApiKeyAuthenticator(
      Array.from({ length: 200 }, (_, t) =>
        tenant(
          `t${t}`,
          Array.from({ length: 100 }, (_, k) => hashApiKey(`gk_${t}_${k}`)),
        ),
      ),
    );
    expect(large.authenticate('gk_199_99')?.id).toBe('t199');

    const time = (authenticator: ApiKeyAuthenticator): number => {
      const started = performance.now();
      for (let i = 0; i < 4_000; i++) authenticator.authenticate(`gk_unknown_${i}`);
      return performance.now() - started;
    };
    time(small);
    time(large);
    // A scan of 20,000 hashes per lookup would be hundreds of times slower; take the best of a
    // few rounds so a busy machine does not make the comparison flaky.
    const ratios = Array.from({ length: 5 }, () => time(large) / time(small));
    expect(Math.min(...ratios)).toBeLessThan(3);
  });
});

describe('request limits and slow clients', () => {
  it('rejects request headers over maxHeaderBytes with 431', async () => {
    const raw = rawTestConfig();
    raw.server = { port: 0, bodyLimitBytes: 2048, maxHeaderBytes: 4096 };
    const port = await listen(raw);
    const { response } = await rawRequest(port, [
      chatRequest([`Authorization: Bearer ${DEMO_KEY}`, `X-Padding: ${'p'.repeat(5000)}`]),
    ]);
    expect(response).toMatch(/^HTTP\/1\.1 431 /);
  });

  it('drops a client that never finishes sending its headers (slowloris)', async () => {
    const raw = rawTestConfig();
    raw.server = { port: 0, bodyLimitBytes: 2048, headersTimeoutMs: 200, requestTimeoutMs: 400 };
    const port = await listen(raw);
    const { response, closedAfterMs } = await rawRequest(
      port,
      ['GET /healthz HTTP/1.1\r\n', 'Host: localhost\r\n', 'X-Slow: 1\r\n', 'X-Slow: 2\r\n'],
      150,
    );
    expect(response).toMatch(/^HTTP\/1\.1 408 /);
    expect(closedAfterMs).toBeGreaterThanOrEqual(190);
    expect(closedAfterMs).toBeLessThan(1_500);
  });

  it('drops a client that trickles its body slower than requestTimeoutMs', async () => {
    const raw = rawTestConfig();
    raw.server = { port: 0, bodyLimitBytes: 2048, headersTimeoutMs: 200, requestTimeoutMs: 400 };
    const port = await listen(raw);
    const request = chatRequest([`Authorization: Bearer ${DEMO_KEY}`]);
    const headerEnd = request.indexOf('\r\n\r\n') + 4;
    const { response, closedAfterMs } = await rawRequest(
      port,
      [request.slice(0, headerEnd), ...request.slice(headerEnd).split('')],
      100,
    );
    // Without a request timeout the server would wait for the rest of the body forever.
    expect(closedAfterMs).toBeGreaterThanOrEqual(390);
    expect(closedAfterMs).toBeLessThan(2_000);
    // Usually the 408 arrives first; if the client's next write raced the close, it sees a reset.
    if (response) expect(response).toMatch(/^HTTP\/1\.1 408 /);
  });

  it('configures keep-alive and socket idle timeouts on the server', async () => {
    const raw = rawTestConfig();
    raw.server = { keepAliveTimeoutMs: 1234, socketIdleTimeoutMs: 45_678, maxHeaderBytes: 8192 };
    gateway = createTestGateway(testConfig(raw));
    await gateway.app.ready();
    const server = gateway.app.server;
    expect(server.keepAliveTimeout).toBe(1234);
    expect(server.timeout).toBe(45_678);
    expect(server.headersTimeout).toBe(10_000);
    expect(server.requestTimeout).toBe(30_000);
  });
});

describe('response security headers', () => {
  it('are set on success, error, streaming and not-found responses', async () => {
    gateway = createTestGateway();
    const responses = [
      await gateway.app.inject({ url: '/v1/models', headers: auth() }),
      await gateway.app.inject({ url: '/v1/models' }),
      await gateway.app.inject({ url: '/nowhere' }),
      await gateway.app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', ...auth() },
        payload: { model: 'default', stream: true, messages: [{ role: 'user', content: 'x' }] },
      }),
    ];
    for (const res of responses) {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        if (name === 'cache-control' && res.headers['content-type']?.includes('event-stream')) {
          continue;
        }
        expect(res.headers[name], `${name} on ${String(res.statusCode)}`).toBe(value);
      }
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers.server).toBeUndefined();
    }
  });
});

describe('admin port', () => {
  function adminConfig() {
    const raw = rawTestConfig();
    raw.server = { port: 0, adminPort: 0, adminHost: '127.0.0.1', bodyLimitBytes: 2048 };
    return testConfig(raw);
  }

  it('moves probes and metrics off the public listener', async () => {
    gateway = createTestGateway(adminConfig());
    for (const url of ['/healthz', '/readyz', '/metrics']) {
      expect((await gateway.app.inject({ url })).statusCode, url).toBe(404);
    }
    expect((await gateway.app.inject({ url: '/v1/models', headers: auth() })).statusCode).toBe(200);
  });

  it('serves only probes and metrics on the admin listener, bound to adminHost', async () => {
    gateway = createTestGateway(adminConfig());
    const admin = buildAdminApp(gateway.deps);
    extraApps.push(admin);
    const { adminHost } = gateway.deps.config.server;
    await admin.listen({ host: adminHost ?? '', port: 0 });
    const address = admin.server.address() as AddressInfo;
    expect(address.address).toBe('127.0.0.1');

    const base = `http://127.0.0.1:${address.port}`;
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/readyz`)).status).toBe(200);
    const metrics = await fetch(`${base}/metrics`);
    expect(metrics.status).toBe(200);
    expect(await metrics.text()).toContain('gateway_build_info');
    expect((await fetch(`${base}/v1/models`, { headers: auth() })).status).toBe(404);
  });
});
