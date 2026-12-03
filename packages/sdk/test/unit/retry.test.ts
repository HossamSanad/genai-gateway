import { describe, expect, it } from 'vitest';
import { DEFAULT_RETRY_POLICY, parseRetryAfter, retryDelay } from '../../src/retry.js';

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

describe('parseRetryAfter', () => {
  it.each<[Record<string, string>, number | undefined]>([
    [{}, undefined],
    [{ 'retry-after': '' }, undefined],
    [{ 'retry-after': '3' }, 3000],
    [{ 'retry-after': ' 0 ' }, 0],
    [{ 'retry-after': 'Thu, 15 Jan 2026 12:00:30 GMT' }, 30_000],
    [{ 'retry-after': 'Thu, 15 Jan 2026 11:00:00 GMT' }, 0],
    [{ 'retry-after': 'soon' }, undefined],
    [{ 'retry-after': '-1' }, undefined],
    [{ 'retry-after-ms': '250', 'retry-after': '3' }, 250],
    [{ 'retry-after-ms': 'x', 'retry-after': '3' }, 3000],
  ])('parses %o', (headers, expected) => {
    expect(parseRetryAfter(new Headers(headers), NOW)).toBe(expected);
  });
});

describe('retryDelay', () => {
  it('draws full jitter from an exponentially growing, capped window', () => {
    const policy = { ...DEFAULT_RETRY_POLICY, baseDelayMs: 100, maxDelayMs: 1000 };
    expect([0, 1, 2, 3, 4, 10].map((n) => retryDelay(n, policy, () => 0.999, undefined))).toEqual([
      99.9, 199.8, 399.6, 799.2, 999, 999,
    ]);
    expect(retryDelay(3, policy, () => 0, undefined)).toBe(0);
  });

  it('waits at least retry-after, but refuses waits beyond maxRetryAfterMs', () => {
    expect(retryDelay(0, DEFAULT_RETRY_POLICY, () => 0.5, 5000)).toBe(5000);
    expect(retryDelay(0, DEFAULT_RETRY_POLICY, () => 0.5, 10)).toBe(250);
    expect(retryDelay(0, DEFAULT_RETRY_POLICY, () => 0.5, 60_000)).toBe(60_000);
    expect(retryDelay(0, DEFAULT_RETRY_POLICY, () => 0.5, 60_001)).toBeUndefined();
  });
});
