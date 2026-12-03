import type { StoreErrorPolicy } from '../config/index.js';
import type { Clock } from '../domain/index.js';
import { GatewayError } from '../errors.js';
import type { Logger, LimitsStoreOp, Metrics } from '../observability/index.js';
import {
  quotaStatus,
  utcDay,
  type QuotaAdmission,
  type QuotaReservation,
  type QuotaStatus,
  type QuotaStore,
} from './quota.js';
import type { RateLimitDecision, RateLimiter } from './rate-limiter.js';

export interface StoreErrorReporterDeps {
  metrics: Metrics;
  logger: Logger;
  clock: Clock;
  /** At most one log line per interval; the metric counts every error. */
  logIntervalMs?: number;
}

/**
 * Counts every limit-store failure and logs at most one line per interval, with the number of
 * failures suppressed since the last line, so an outage cannot flood the logs.
 */
export class StoreErrorReporter {
  private lastLoggedAt = Number.NEGATIVE_INFINITY;
  private suppressed = 0;
  private readonly intervalMs: number;

  constructor(private readonly deps: StoreErrorReporterDeps) {
    this.intervalMs = deps.logIntervalMs ?? 10_000;
  }

  report(op: LimitsStoreOp, error: unknown): void {
    this.deps.metrics.countLimitsStoreError({ op });
    const now = this.deps.clock.now();
    if (now - this.lastLoggedAt < this.intervalMs) {
      this.suppressed += 1;
      return;
    }
    this.deps.logger.warn(
      {
        op,
        error: error instanceof Error ? error.message : String(error),
        suppressedSinceLastLog: this.suppressed,
      },
      'limit store unavailable',
    );
    this.lastLoggedAt = now;
    this.suppressed = 0;
  }
}

function limitsUnavailable(cause: unknown): GatewayError {
  return new GatewayError('limits_unavailable', 'Rate limits cannot be checked right now.', {
    headers: { 'retry-after': '1' },
    cause,
  });
}

/** Applies the configured failure policy around a (remote) rate limiter. */
export class GuardedRateLimiter implements RateLimiter {
  constructor(
    private readonly inner: RateLimiter,
    private readonly policy: StoreErrorPolicy,
    private readonly reporter: StoreErrorReporter,
  ) {}

  async consume(key: string, requestsPerMinute: number): Promise<RateLimitDecision> {
    try {
      return await this.inner.consume(key, requestsPerMinute);
    } catch (error) {
      this.reporter.report('rate_limit', error);
      if (this.policy === 'fail-closed') throw limitsUnavailable(error);
      return {
        allowed: true,
        limit: requestsPerMinute,
        remaining: requestsPerMinute,
        resetMs: 0,
        retryAfterMs: 0,
        degraded: true,
      };
    }
  }
}

/**
 * Applies the configured failure policy around a (remote) quota store. Settlement never fails a
 * request: the response has already been produced, so a failed settlement is counted and logged.
 */
export class GuardedQuotaStore implements QuotaStore {
  constructor(
    private readonly inner: QuotaStore,
    private readonly policy: StoreErrorPolicy,
    private readonly reporter: StoreErrorReporter,
    private readonly clock: Clock,
  ) {}

  check(tenantId: string, tokensPerDay: number): Promise<QuotaStatus> {
    return this.inner.check(tenantId, tokensPerDay).catch((error: unknown) => {
      this.reporter.report('quota_check', error);
      throw error;
    });
  }

  async reserve(
    tenantId: string,
    tokensPerDay: number,
    estimatedTokens: number,
  ): Promise<QuotaAdmission> {
    try {
      return await this.inner.reserve(tenantId, tokensPerDay, estimatedTokens);
    } catch (error) {
      this.reporter.report('quota_reserve', error);
      if (this.policy === 'fail-closed') throw limitsUnavailable(error);
      const day = utcDay(this.clock.now());
      // Nothing was reserved, so settlement charges the full actual usage if Redis is back.
      return {
        ...quotaStatus(0, tokensPerDay, day),
        allowed: true,
        reservation: { tenantId, day, tokens: 0 },
      };
    }
  }

  async settle(reservation: QuotaReservation, actualTokens: number): Promise<void> {
    try {
      await this.inner.settle(reservation, actualTokens);
    } catch (error) {
      this.reporter.report('quota_settle', error);
    }
  }
}
