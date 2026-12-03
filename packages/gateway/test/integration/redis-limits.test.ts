import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import type { GatewayConfig } from '../../src/config/index.js';
import { buildDeps, type GatewayDeps } from '../../src/container.js';
import { systemClock } from '../../src/domain/index.js';
import { GatewayError } from '../../src/errors.js';
import {
  DAY_MS,
  GuardedQuotaStore,
  GuardedRateLimiter,
  LIMIT_SCRIPTS,
  RedisQuotaStore,
  RedisRateLimiter,
  StoreErrorReporter,
  utcDay,
  type QuotaAdmission,
  type RedisLimitsConnection,
} from '../../src/limits/index.js';
import { PromMetrics } from '../../src/observability/index.js';
import { ManualClock } from '../helpers/clock.js';
import { LIMITED_KEY, auth, metricValue, rawTestConfig, testConfig } from '../helpers/fixtures.js';
import {
  captureLogger,
  killableRedis,
  openConnection,
  redisConfig,
  redisSuiteName,
  redisUrl,
  uniquePrefix,
} from '../helpers/redis.js';
import { startProxy, type SpawnedRedis } from '../helpers/redis-server.js';

function admitted(admission: QuotaAdmission) {
  if (!admission.allowed) throw new Error('expected the request to be admitted');
  return admission.reservation;
}

describe.skipIf(!redisUrl)(redisSuiteName('Redis limit store'), () => {
  let admin: Redis;
  const connections: RedisLimitsConnection[] = [];
  const servers: SpawnedRedis[] = [];
  const apps: FastifyInstance[] = [];
  const allDeps: GatewayDeps[] = [];

  async function open(config = redisConfig(), url = redisUrl): Promise<RedisLimitsConnection> {
    const connection = await openConnection(url, config);
    connections.push(connection);
    return connection;
  }

  async function ownServer(): Promise<SpawnedRedis> {
    const server = await killableRedis();
    servers.push(server);
    return server;
  }

  beforeAll(() => {
    admin = new Redis(redisUrl);
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
    await Promise.all(allDeps.splice(0).map((deps) => deps.close()));
    await Promise.all(connections.splice(0).map((connection) => connection.close()));
    await Promise.all(servers.splice(0).map((server) => server.kill()));
  });

  afterAll(async () => {
    await admin.quit();
  });

  describe('token bucket', () => {
    it('has the same semantics as the in-memory limiter', async () => {
      const config = redisConfig();
      const limiter = new RedisRateLimiter((await open(config)).redis, config.keyPrefix);
      const decisions = [];
      for (let i = 0; i < 3; i++) decisions.push(await limiter.consume('t', 3));
      expect(decisions.map((d) => [d.allowed, d.remaining])).toEqual([
        [true, 2],
        [true, 1],
        [true, 0],
      ]);
      const denied = await limiter.consume('t', 3);
      expect(denied).toMatchObject({ allowed: false, limit: 3, remaining: 0 });
      // One token per 20 s; a few milliseconds of real time have already refilled a little.
      expect(denied.retryAfterMs).toBeGreaterThan(19_000);
      expect(denied.retryAfterMs).toBeLessThanOrEqual(20_000);
      expect(denied.resetMs).toBeGreaterThan(59_000);
      expect(denied.resetMs).toBeLessThanOrEqual(60_000);
    });

    it('two replicas sharing one Redis never jointly exceed the bucket under concurrent load', async () => {
      const config = redisConfig();
      const [a, b] = await Promise.all([open(config), open(config)]);
      const replicaA = new RedisRateLimiter(a.redis, config.keyPrefix);
      const replicaB = new RedisRateLimiter(b.redis, config.keyPrefix);
      const capacity = 50;
      const started = performance.now();
      const decisions = await Promise.all(
        Array.from({ length: 400 }, (_, i) =>
          (i % 2 === 0 ? replicaA : replicaB).consume('tenant', capacity),
        ),
      );
      const elapsedMs = performance.now() - started;
      const allowed = decisions.filter((d) => d.allowed).length;
      // Tokens that refilled while the burst ran may admit a few more; never anything beyond that.
      const refilled = Math.floor((elapsedMs * capacity) / 60_000);
      expect(allowed).toBeGreaterThanOrEqual(capacity);
      expect(allowed).toBeLessThanOrEqual(capacity + refilled);
      // Both replicas served part of the burst, so the shared bucket really was contended.
      expect(decisions.some((d, i) => i % 2 === 0 && d.allowed)).toBe(true);
      expect(decisions.some((d, i) => i % 2 === 1 && d.allowed)).toBe(true);
    });

    it('refills continuously at the configured rate', async () => {
      const config = redisConfig();
      const limiter = new RedisRateLimiter((await open(config)).redis, config.keyPrefix);
      // 120 per minute: one token every 500 ms.
      const burst = await Promise.all(Array.from({ length: 120 }, () => limiter.consume('t', 120)));
      expect(burst.every((d) => d.allowed)).toBe(true);
      const denied = await limiter.consume('t', 120);
      expect(denied.allowed).toBe(false);
      expect(denied.retryAfterMs).toBeGreaterThan(0);
      expect(denied.retryAfterMs).toBeLessThanOrEqual(500);
      await sleep(denied.retryAfterMs + 50);
      expect((await limiter.consume('t', 120)).allowed).toBe(true);
      expect((await limiter.consume('t', 120)).allowed).toBe(false);
    });

    it('expires the bucket key once the bucket would be full again', async () => {
      const config = redisConfig();
      const limiter = new RedisRateLimiter((await open(config)).redis, config.keyPrefix);
      // 600 per minute: one token per 100 ms, so after one request the bucket is full in 100 ms.
      const decision = await limiter.consume('t', 600);
      expect(decision.resetMs).toBe(100);
      const ttl = await admin.pttl(limiter.key('t'));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(100);
      await sleep(250);
      expect(await admin.exists(limiter.key('t'))).toBe(0);
      expect((await limiter.consume('t', 600)).remaining).toBe(599);
    });

    it('recovers from NOSCRIPT after SCRIPT FLUSH by loading the script again', async () => {
      const config = redisConfig();
      const limiter = new RedisRateLimiter((await open(config)).redis, config.keyPrefix);
      await limiter.consume('t', 10);
      expect(await admin.script('EXISTS', LIMIT_SCRIPTS.tokenBucket.sha)).toEqual([1]);
      await admin.script('FLUSH');
      expect(await admin.script('EXISTS', LIMIT_SCRIPTS.tokenBucket.sha)).toEqual([0]);
      expect(await limiter.consume('t', 10)).toMatchObject({ allowed: true, remaining: 8 });
      expect(await admin.script('EXISTS', LIMIT_SCRIPTS.tokenBucket.sha)).toEqual([1]);
    });
  });

  describe('quota', () => {
    it('reserves atomically across replicas: concurrent requests see each other', async () => {
      const config = redisConfig();
      const [a, b] = await Promise.all([open(config), open(config)]);
      const replicaA = new RedisQuotaStore(a.redis, config.keyPrefix, systemClock);
      const replicaB = new RedisQuotaStore(b.redis, config.keyPrefix, systemClock);
      const replica = (i: number) => (i % 2 === 0 ? replicaA : replicaB);
      const admissions = await Promise.all(
        Array.from({ length: 40 }, (_, i) => replica(i).reserve('tenant', 1000, 300)),
      );
      const reservations = admissions.flatMap((r) => (r.allowed ? [r.reservation] : []));
      // Admitted at 0, 300, 600 and 900; everything after sees >= 1000.
      expect(reservations).toHaveLength(4);
      expect(await replicaA.check('tenant', 1000)).toMatchObject({
        used: 1200,
        allowed: false,
      });

      // Settling replaces each estimate with actual usage (here at most the estimate), so the
      // total ends at most one request above the limit.
      const actual = [250, 300, 120, 299];
      await Promise.all(reservations.map((r, i) => replica(i).settle(r, actual[i] ?? 0)));
      const { used } = await replicaB.check('tenant', 1000);
      expect(used).toBe(969);
      expect(used).toBeLessThanOrEqual(1000 + 300);
    });

    it('rejects without reserving once the day is used up, and resets the next UTC day', async () => {
      // One second before the coming midnight: keys expire relative to Redis' real clock, so the
      // simulated day must not lie in the past.
      const firstDay = utcDay(Date.now()) + 1;
      const clock = new ManualClock((firstDay + 1) * DAY_MS - 1_000);
      const config = redisConfig();
      const store = new RedisQuotaStore((await open(config)).redis, config.keyPrefix, clock);
      const yesterday = admitted(await store.reserve('t', 100, 100));
      const rejected = await store.reserve('t', 100, 10);
      expect(rejected).toMatchObject({
        allowed: false,
        used: 100,
        resetAt: (firstDay + 1) * DAY_MS,
      });
      clock.advance(2_000);
      expect(await store.check('t', 100)).toMatchObject({ allowed: true, used: 0 });
      // A request that spanned midnight settles against the day it was admitted on.
      await store.settle(yesterday, 40);
      expect(await admin.get(store.key('t', firstDay))).toBe('40');
      expect(await store.check('t', 100)).toMatchObject({ used: 0 });
    });

    it('expires each day counter at the end of the following day', async () => {
      const config = redisConfig();
      const store = new RedisQuotaStore((await open(config)).redis, config.keyPrefix, systemClock);
      const reservation = admitted(await store.reserve('t', 100, 10));
      const ttl = await admin.pttl(store.key('t', reservation.day));
      const expected = (reservation.day + 2) * DAY_MS - Date.now();
      expect(Math.abs(ttl - expected)).toBeLessThan(5_000);
    });
  });

  describe('failure policy', () => {
    function guarded(
      connection: RedisLimitsConnection,
      prefix: string,
      policy: 'fail-open' | 'fail-closed',
    ) {
      const metrics = new PromMetrics();
      const { logger, lines } = captureLogger();
      const reporter = new StoreErrorReporter({ metrics, logger, clock: systemClock });
      return {
        metrics,
        warnings: () => lines().filter((l) => l.msg === 'limit store unavailable'),
        limiter: new GuardedRateLimiter(
          new RedisRateLimiter(connection.redis, prefix),
          policy,
          reporter,
        ),
        quota: new GuardedQuotaStore(
          new RedisQuotaStore(connection.redis, prefix, systemClock),
          policy,
          reporter,
          systemClock,
        ),
      };
    }

    it('fails open while Redis is down, with one log line, and enforces again once it is back', async () => {
      const server = await ownServer();
      const config = redisConfig();
      const connection = await open(config, server.url);
      const { limiter, quota, metrics, warnings } = guarded(
        connection,
        config.keyPrefix,
        'fail-open',
      );
      expect((await limiter.consume('t', 1)).allowed).toBe(true);
      expect((await limiter.consume('t', 1)).allowed).toBe(false);

      await server.kill();
      const started = performance.now();
      const during = await Promise.all(Array.from({ length: 20 }, () => limiter.consume('t', 1)));
      expect(performance.now() - started).toBeLessThan(500);
      expect(during.every((d) => d.allowed && d.degraded === true)).toBe(true);
      const admission = await quota.reserve('t', 10, 5);
      expect(admitted(admission).tokens).toBe(0);
      await expect(quota.settle(admitted(admission), 5)).resolves.toBeUndefined();

      expect(
        await metricValue(metrics, 'gateway_limits_store_errors_total', { op: 'rate_limit' }),
      ).toBe(20);
      expect(
        await metricValue(metrics, 'gateway_limits_store_errors_total', { op: 'quota_reserve' }),
      ).toBe(1);
      expect(
        await metricValue(metrics, 'gateway_limits_store_errors_total', { op: 'quota_settle' }),
      ).toBe(1);
      expect(warnings()).toHaveLength(1);

      await server.restart();
      await vi.waitFor(
        () => {
          expect(connection.connected).toBe(true);
        },
        { timeout: 5_000, interval: 50 },
      );
      // Limits are enforced again (a fresh bucket: a restarted server may or may not keep data).
      const after = await limiter.consume('t2', 1);
      expect(after.degraded).toBeUndefined();
      expect(after.allowed).toBe(true);
      expect(await limiter.consume('t2', 1)).toMatchObject({ allowed: false });
    });

    it('fails closed when configured: requests get limits_unavailable, settlement never throws', async () => {
      const server = await ownServer();
      const config = redisConfig();
      const connection = await open(config, server.url);
      const { limiter, quota } = guarded(connection, config.keyPrefix, 'fail-closed');
      const reservation = admitted(await quota.reserve('t', 1000, 10));

      await server.kill();
      const rejection = await limiter.consume('t', 10).catch((error: unknown) => error);
      expect(rejection).toBeInstanceOf(GatewayError);
      expect(rejection).toMatchObject({ code: 'limits_unavailable', status: 503 });
      await expect(quota.reserve('t', 1000, 10)).rejects.toMatchObject({
        code: 'limits_unavailable',
      });
      await expect(quota.settle(reservation, 10)).resolves.toBeUndefined();
    });

    it('bounds a slow Redis by the command timeout', async () => {
      const proxy = await startProxy(redisUrl);
      servers.push(proxy);
      const config = redisConfig({ commandTimeoutMs: 50 });
      const connection = await open(config, proxy.url);
      const { limiter, metrics } = guarded(connection, config.keyPrefix, 'fail-open');
      expect((await limiter.consume('t', 10)).degraded).toBeUndefined();

      proxy.stall(400);
      const started = performance.now();
      const decision = await limiter.consume('t', 10);
      const elapsedMs = performance.now() - started;
      expect(decision).toMatchObject({ allowed: true, degraded: true });
      expect(elapsedMs).toBeGreaterThanOrEqual(45);
      expect(elapsedMs).toBeLessThan(300);
      expect(
        await metricValue(metrics, 'gateway_limits_store_errors_total', { op: 'rate_limit' }),
      ).toBe(1);

      await sleep(450);
      expect((await limiter.consume('t', 10)).degraded).toBeUndefined();
    });
  });

  describe('through the gateway', () => {
    function redisGatewayConfig(
      prefix: string,
      onStoreError: { rateLimit?: string; quota?: string } = {},
    ): GatewayConfig {
      return testConfig({
        ...rawTestConfig(),
        limits: {
          store: 'redis',
          redis: { urlEnv: 'TEST_REDIS_URL', keyPrefix: prefix },
          onStoreError,
        },
      });
    }

    async function replica(config: GatewayConfig, url: string, start = true) {
      const metrics = new PromMetrics();
      const deps = buildDeps(config, {
        env: { TEST_REDIS_URL: url },
        metrics,
        logger: captureLogger().logger,
      });
      allDeps.push(deps);
      if (start) await deps.start();
      const app = buildApp(deps);
      apps.push(app);
      return { app, deps, metrics };
    }

    const chat = (app: FastifyInstance) =>
      app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', ...auth(LIMITED_KEY) },
        payload: {
          model: 'default',
          max_tokens: 1,
          messages: [{ role: 'user', content: 'Hello gateway' }],
        },
      });

    it('enforces one tenant rate limit across replicas', async () => {
      const config = redisGatewayConfig(uniquePrefix());
      const a = await replica(config, redisUrl);
      const b = await replica(config, redisUrl);
      // The tenant may make 2 requests per minute in total, wherever they land.
      expect((await chat(a.app)).statusCode).toBe(200);
      expect((await chat(b.app)).statusCode).toBe(200);
      const third = await chat(a.app);
      expect(third.statusCode).toBe(429);
      expect(third.json<{ error: { code: string } }>().error.code).toBe('rate_limit_exceeded');
      // Both requests were settled to actual usage (3 prompt + 1 completion each).
      expect((await a.deps.quotaStore.check('limited', 10)).used).toBe(8);
    });

    it('is not ready until Redis has been reached once; later outages do not flip readiness', async () => {
      const server = await ownServer();
      const config = redisGatewayConfig(uniquePrefix());
      const { app, deps, metrics } = await replica(config, server.url, false);

      const starting = await app.inject({ url: '/readyz' });
      expect(starting.statusCode).toBe(503);
      expect(starting.json()).toEqual({ status: 'starting', checks: { limitsStore: 'down' } });

      await deps.start();
      const ready = await app.inject({ url: '/readyz' });
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toEqual({ status: 'ready', checks: { limitsStore: 'up' } });

      await server.kill();
      await vi.waitFor(async () => {
        const res = await app.inject({ url: '/readyz' });
        expect(res.json()).toEqual({ status: 'ready', checks: { limitsStore: 'down' } });
        expect(res.statusCode).toBe(200);
      });

      // Default policy: fail open, without made-up rate-limit headers.
      const res = await chat(app);
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-ratelimit-limit']).toBeUndefined();
      expect(
        await metricValue(metrics, 'gateway_limits_store_errors_total', { op: 'rate_limit' }),
      ).toBe(1);
    });

    it('returns 503 limits_unavailable when quota is configured to fail closed', async () => {
      const server = await ownServer();
      const config = redisGatewayConfig(uniquePrefix(), { quota: 'fail-closed' });
      const { app } = await replica(config, server.url);
      await server.kill();
      const res = await chat(app);
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('1');
      expect(res.json<{ error: { code: string } }>().error.code).toBe('limits_unavailable');
    });

    it('closes the Redis connection on shutdown', async () => {
      const config = redisGatewayConfig(uniquePrefix());
      const { deps } = await replica(config, redisUrl);
      const named = async () =>
        String(await admin.client('LIST'))
          .split('\n')
          .filter((line) => line.includes('name=genai-gateway-limits')).length;
      // Connections of earlier tests may take a moment to disappear server-side.
      await vi.waitFor(async () => {
        expect(await named()).toBe(1);
      });
      await deps.close();
      await vi.waitFor(async () => {
        expect(await named()).toBe(0);
      });
      expect(deps.readiness.report().checks).toEqual({ limitsStore: 'down' });
    });
  });
});
