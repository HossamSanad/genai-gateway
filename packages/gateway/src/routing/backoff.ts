import type { ResilienceConfig } from '../config/index.js';
import type { RandomSource } from '../domain/index.js';

export type BackoffConfig = Pick<ResilienceConfig, 'backoffBaseMs' | 'backoffMaxMs'>;

/**
 * Delay before retry number `retry` (0 for the first retry): exponential backoff with full
 * jitter, `random() * min(max, base * 2^retry)`. An upstream `retry-after` raises the delay to at
 * least that value; the result never exceeds `backoffMaxMs`, so one slow hint cannot stall a
 * request beyond the operator's bound.
 */
export function backoffDelay(
  retry: number,
  config: BackoffConfig,
  random: RandomSource,
  retryAfterMs?: number,
): number {
  const ceiling = Math.min(config.backoffMaxMs, config.backoffBaseMs * 2 ** retry);
  const jittered = Math.floor(random() * ceiling);
  const delay = retryAfterMs === undefined ? jittered : Math.max(jittered, retryAfterMs);
  return Math.min(delay, config.backoffMaxMs);
}
