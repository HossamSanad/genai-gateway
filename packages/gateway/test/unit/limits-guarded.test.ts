import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { GatewayError } from '../../src/errors.js';
import {
  GuardedQuotaStore,
  GuardedRateLimiter,
  InMemoryQuotaStore,
  InMemoryRateLimiter,
  StoreErrorReporter,
  utcDay,
  type QuotaStore,
  type RateLimiter,
} from '../../src/limits/index.js';
import { PromMetrics, createLogger } from '../../src/observability/index.js';
import { ManualClock } from '../helpers/clock.js';
import { metricValue } from '../helpers/fixtures.js';

const down = new Error('connect ECONNREFUSED 127.0.0.1:6379');

const brokenLimiter: RateLimiter = { consume: () => Promise.reject(down) };
const brokenQuota: QuotaStore = {
  check: () => Promise.reject(down),
  reserve: () => Promise.reject(down),
  settle: () => Promise.reject(down),
};

function setup() {
  const clock = new ManualClock();
  const metrics = new PromMetrics();
  const lines: Record<string, unknown>[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      callback();
    },
  });
  const reporter = new StoreErrorReporter({
    metrics,
    logger: createLogger({ destination }),
    clock,
    logIntervalMs: 10_000,
  });
  return { clock, metrics, lines, reporter };
}

describe('StoreErrorReporter', () => {
  it('counts every error but logs at most once per interval, with the suppressed count', async () => {
    const { clock, metrics, lines, reporter } = setup();
    for (let i = 0; i < 5; i++) reporter.report('rate_limit', down);
    reporter.report('quota_reserve', 'not an Error');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'warn',
      msg: 'limit store unavailable',
      op: 'rate_limit',
      error: down.message,
      suppressedSinceLastLog: 0,
    });

    clock.advance(9_999);
    reporter.report('rate_limit', down);
    expect(lines).toHaveLength(1);
    clock.advance(1);
    reporter.report('quota_settle', down);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ op: 'quota_settle', suppressedSinceLastLog: 6 });

    expect(
      await metricValue(metrics, 'gateway_limits_store_errors_total', { op: 'rate_limit' }),
    ).toBe(6);
    expect(
      await metricValue(metrics, 'gateway_limits_store_errors_total', { op: 'quota_reserve' }),
    ).toBe(1);
  });
});

describe('GuardedRateLimiter', () => {
  it('passes decisions through while the store works', async () => {
    const { reporter } = setup();
    const limiter = new GuardedRateLimiter(
      new InMemoryRateLimiter(new ManualClock()),
      'fail-closed',
      reporter,
    );
    expect(await limiter.consume('t', 1)).toMatchObject({ allowed: true });
    expect(await limiter.consume('t', 1)).toMatchObject({ allowed: false });
  });

  it('fail-open admits and marks the decision as degraded', async () => {
    const { reporter, metrics } = setup();
    const limiter = new GuardedRateLimiter(brokenLimiter, 'fail-open', reporter);
    expect(await limiter.consume('t', 7)).toEqual({
      allowed: true,
      limit: 7,
      remaining: 7,
      resetMs: 0,
      retryAfterMs: 0,
      degraded: true,
    });
    expect(
      await metricValue(metrics, 'gateway_limits_store_errors_total', { op: 'rate_limit' }),
    ).toBe(1);
  });

  it('fail-closed rejects with limits_unavailable and retry-after', async () => {
    const { reporter } = setup();
    const limiter = new GuardedRateLimiter(brokenLimiter, 'fail-closed', reporter);
    const error = await limiter.consume('t', 7).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect(error).toMatchObject({
      code: 'limits_unavailable',
      status: 503,
      headers: { 'retry-after': '1' },
    });
  });
});

describe('GuardedQuotaStore', () => {
  it('fail-open admits with an empty reservation, so settlement charges the full usage', async () => {
    const { reporter, clock } = setup();
    const store = new GuardedQuotaStore(brokenQuota, 'fail-open', reporter, clock);
    const admission = await store.reserve('t', 100, 40);
    expect(admission).toMatchObject({ allowed: true, used: 0, remaining: 100 });
    if (!admission.allowed) throw new Error('unreachable');
    expect(admission.reservation).toEqual({ tenantId: 't', day: utcDay(clock.now()), tokens: 0 });
  });

  it('fail-closed rejects admission but never fails settlement', async () => {
    const { reporter, clock, metrics } = setup();
    const store = new GuardedQuotaStore(brokenQuota, 'fail-closed', reporter, clock);
    await expect(store.reserve('t', 100, 1)).rejects.toMatchObject({ code: 'limits_unavailable' });
    await expect(
      store.settle({ tenantId: 't', day: utcDay(clock.now()), tokens: 1 }, 5),
    ).resolves.toBeUndefined();
    await expect(store.check('t', 100)).rejects.toBe(down);
    for (const op of ['quota_reserve', 'quota_settle', 'quota_check']) {
      expect(await metricValue(metrics, 'gateway_limits_store_errors_total', { op })).toBe(1);
    }
  });

  it('delegates while the store works', async () => {
    const { reporter, clock } = setup();
    const store = new GuardedQuotaStore(
      new InMemoryQuotaStore(clock),
      'fail-closed',
      reporter,
      clock,
    );
    const admission = await store.reserve('t', 100, 10);
    if (!admission.allowed) throw new Error('unreachable');
    await store.settle(admission.reservation, 4);
    expect((await store.check('t', 100)).used).toBe(4);
  });
});
