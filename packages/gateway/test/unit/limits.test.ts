import { describe, expect, it } from 'vitest';
import { InMemoryQuotaStore, InMemoryRateLimiter, utcDay } from '../../src/limits/index.js';
import { ManualClock } from '../helpers/clock.js';

describe('InMemoryRateLimiter (token bucket)', () => {
  it('allows a burst up to the limit, then rejects with retry-after', async () => {
    const clock = new ManualClock();
    const limiter = new InMemoryRateLimiter(clock);
    const decisions = [];
    for (let i = 0; i < 3; i++) decisions.push(await limiter.consume('t', 3));
    expect(decisions.map((d) => [d.allowed, d.remaining])).toEqual([
      [true, 2],
      [true, 1],
      [true, 0],
    ]);
    const denied = await limiter.consume('t', 3);
    expect(denied).toEqual({
      allowed: false,
      limit: 3,
      remaining: 0,
      resetMs: 60_000,
      retryAfterMs: 20_000,
    });
  });

  it('refills continuously at limit per minute', async () => {
    const clock = new ManualClock();
    const limiter = new InMemoryRateLimiter(clock);
    for (let i = 0; i < 60; i++) await limiter.consume('t', 60);
    expect((await limiter.consume('t', 60)).allowed).toBe(false);
    clock.advance(999);
    expect((await limiter.consume('t', 60)).allowed).toBe(false);
    clock.advance(1);
    const allowed = await limiter.consume('t', 60);
    expect(allowed.allowed).toBe(true);
    clock.advance(10 * 60_000);
    expect((await limiter.consume('t', 60)).remaining).toBe(59);
  });

  it('keeps independent buckets per key', async () => {
    const limiter = new InMemoryRateLimiter(new ManualClock());
    await limiter.consume('a', 1);
    expect((await limiter.consume('a', 1)).allowed).toBe(false);
    expect((await limiter.consume('b', 1)).allowed).toBe(true);
  });

  it('reports time until the bucket is full', async () => {
    const limiter = new InMemoryRateLimiter(new ManualClock());
    expect((await limiter.consume('t', 60)).resetMs).toBe(1000);
  });
});

describe('InMemoryQuotaStore', () => {
  it('admits while usage is below the limit, reserving the estimate, then settles to actual', async () => {
    const clock = new ManualClock(Date.UTC(2026, 0, 15, 23, 0, 0));
    const store = new InMemoryQuotaStore(clock);
    expect(await store.check('t', 100)).toEqual({
      allowed: true,
      limit: 100,
      used: 0,
      remaining: 100,
      resetAt: Date.UTC(2026, 0, 16),
    });
    const first = await store.reserve('t', 100, 50);
    expect(first).toMatchObject({ allowed: true, used: 50, remaining: 50 });
    if (!first.allowed) throw new Error('unreachable');
    expect(first.reservation).toEqual({ tenantId: 't', day: utcDay(clock.now()), tokens: 50 });
    await store.settle(first.reservation, 60);
    expect((await store.check('t', 100)).used).toBe(60);

    const second = await store.reserve('t', 100, 50);
    expect(second).toMatchObject({ allowed: true, used: 110 });
    if (!second.allowed) throw new Error('unreachable');
    await store.settle(second.reservation, 30);
    expect((await store.check('t', 100)).used).toBe(90);
    expect((await store.check('other', 100)).allowed).toBe(true);
  });

  it('rejects once usage reaches the limit, without reserving', async () => {
    const store = new InMemoryQuotaStore(new ManualClock());
    const admitted = await store.reserve('t', 100, 100);
    expect(admitted.allowed).toBe(true);
    const rejected = await store.reserve('t', 100, 1);
    expect(rejected).toMatchObject({ allowed: false, used: 100, remaining: 0 });
    expect('reservation' in rejected).toBe(false);
    expect((await store.check('t', 100)).used).toBe(100);
  });

  it('lets concurrent reservations see each other, bounding the overshoot to one request', async () => {
    const store = new InMemoryQuotaStore(new ManualClock());
    const admissions = await Promise.all(
      Array.from({ length: 20 }, () => store.reserve('t', 1000, 300)),
    );
    // 0, 300, 600, 900 are below the limit: four admitted, everything after sees >= 1000.
    expect(admissions.filter((a) => a.allowed)).toHaveLength(4);
    expect((await store.check('t', 1000)).used).toBe(1200);
  });

  it('resets at UTC midnight and settles a reservation against the day it was made', async () => {
    const clock = new ManualClock(Date.UTC(2026, 0, 15, 23, 59, 59));
    const store = new InMemoryQuotaStore(clock);
    const admission = await store.reserve('t', 100, 100);
    if (!admission.allowed) throw new Error('unreachable');
    expect((await store.check('t', 100)).allowed).toBe(false);
    clock.advance(1000);
    expect(await store.check('t', 100)).toMatchObject({ allowed: true, used: 0 });
    // Settling yesterday's reservation after midnight does not touch today's counter...
    const today = await store.reserve('t', 100, 5);
    await store.settle(admission.reservation, 10);
    expect((await store.check('t', 100)).used).toBe(5);
    if (!today.allowed) throw new Error('unreachable');
    await store.settle(today.reservation, 7);
    expect((await store.check('t', 100)).used).toBe(7);
  });

  it('starts a counter when a zero-token (fail-open) reservation is settled on a new day', async () => {
    const clock = new ManualClock();
    const store = new InMemoryQuotaStore(clock);
    await store.settle({ tenantId: 't', day: utcDay(clock.now()), tokens: 0 }, 12);
    expect((await store.check('t', 100)).used).toBe(12);
  });

  it('never goes below zero', async () => {
    const store = new InMemoryQuotaStore(new ManualClock());
    const admission = await store.reserve('t', 100, 0);
    if (!admission.allowed) throw new Error('unreachable');
    await store.settle(admission.reservation, -5);
    expect((await store.check('t', 1)).used).toBe(0);
  });
});
