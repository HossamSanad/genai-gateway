import { describe, expect, it } from 'vitest';
import { InMemoryQuotaStore, InMemoryRateLimiter } from '../../src/limits/index.js';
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
  it('admits while usage is below the daily limit and charges actual usage', async () => {
    const clock = new ManualClock(Date.UTC(2026, 0, 15, 23, 0, 0));
    const store = new InMemoryQuotaStore(clock);
    expect(await store.check('t', 100)).toEqual({
      allowed: true,
      limit: 100,
      used: 0,
      remaining: 100,
      resetAt: Date.UTC(2026, 0, 16),
    });
    await store.charge('t', 60);
    expect((await store.check('t', 100)).remaining).toBe(40);
    await store.charge('t', 60);
    expect(await store.check('t', 100)).toMatchObject({ allowed: false, used: 120, remaining: 0 });
    expect((await store.check('other', 100)).allowed).toBe(true);
  });

  it('resets at UTC midnight', async () => {
    const clock = new ManualClock(Date.UTC(2026, 0, 15, 23, 59, 59));
    const store = new InMemoryQuotaStore(clock);
    await store.charge('t', 100);
    expect((await store.check('t', 100)).allowed).toBe(false);
    clock.advance(1000);
    expect(await store.check('t', 100)).toMatchObject({ allowed: true, used: 0 });
    await store.charge('t', 5);
    expect((await store.check('t', 100)).used).toBe(5);
  });

  it('ignores zero charges', async () => {
    const store = new InMemoryQuotaStore(new ManualClock());
    await store.charge('t', 0);
    expect((await store.check('t', 1)).used).toBe(0);
  });
});
