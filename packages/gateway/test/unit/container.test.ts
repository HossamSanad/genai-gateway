import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/config/index.js';
import { buildDeps } from '../../src/container.js';
import { InMemoryQuotaStore, InMemoryRateLimiter } from '../../src/limits/index.js';
import { captureLogger } from '../helpers/redis.js';
import { rawTestConfig, testConfig } from '../helpers/fixtures.js';

function redisConfig() {
  return testConfig({
    ...rawTestConfig(),
    limits: { store: 'redis', redis: { urlEnv: 'LIMITS_REDIS_URL', connectTimeoutMs: 200 } },
  });
}

/** A port nothing listens on: connections are refused at once. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  return port;
}

describe('buildDeps limits wiring', () => {
  it('uses the in-memory limiters by default, with no readiness checks', async () => {
    const deps = buildDeps(testConfig(), { env: {}, logger: captureLogger().logger });
    expect(deps.rateLimiter).toBeInstanceOf(InMemoryRateLimiter);
    expect(deps.quotaStore).toBeInstanceOf(InMemoryQuotaStore);
    await deps.start();
    expect(deps.readiness.report()).toEqual({ status: 'ready', checks: {} });
    await deps.close();
  });

  it('fails fast when the Redis URL variable is not set', () => {
    expect(() => buildDeps(redisConfig(), { env: {} })).toThrow(ConfigError);
    try {
      buildDeps(redisConfig(), { env: {} });
    } catch (error) {
      expect((error as ConfigError).problems).toEqual([
        'limits.redis.urlEnv: environment variable LIMITS_REDIS_URL is not set',
      ]);
    }
  });

  it('starts even when Redis is unreachable, stays not-ready, and fails open meanwhile', async () => {
    const { logger, lines } = captureLogger();
    const deps = buildDeps(redisConfig(), {
      env: { LIMITS_REDIS_URL: `redis://127.0.0.1:${String(await closedPort())}` },
      logger,
    });
    await deps.start();
    expect(
      lines().some(
        (l) => l.msg === 'limit store unreachable at startup; retrying in the background',
      ),
    ).toBe(true);
    expect(deps.readiness.report()).toEqual({
      status: 'starting',
      checks: { limitsStore: 'down' },
    });
    expect(await deps.rateLimiter.consume('t', 1)).toMatchObject({ allowed: true, degraded: true });
    await deps.close();
  });
});
