import type { ResilienceConfig } from '../config/index.js';
import type { Clock } from '../domain/index.js';
import type { Metrics } from '../observability/index.js';

export interface TargetKey {
  provider: string;
  model: string;
}

/**
 * Per-target circuit breaker: `closed → open` after `failureThreshold` consecutive failures,
 * `open → half-open` after `cooldownMs`, and a single half-open probe decides between `closed`
 * and `open`. State changes are reported through `Metrics.setCircuitState`.
 */
export interface CircuitBreaker {
  /** Whether an attempt may be made now. In half-open state, only the first caller gets `true`. */
  tryAcquire(target: TargetKey): boolean;
  onSuccess(target: TargetKey): void;
  onFailure(target: TargetKey): void;
}

export interface CircuitBreakerDeps {
  clock: Clock;
  metrics: Metrics;
}

/** Phase-1 breaker: every circuit stays closed. */
export class AlwaysClosedCircuitBreaker implements CircuitBreaker {
  tryAcquire(): boolean {
    return true;
  }

  onSuccess(): void {
    // Nothing to track while circuits never open.
  }

  onFailure(): void {
    // Nothing to track while circuits never open.
  }
}

// HANDOFF(routing): return a real per-target circuit breaker built from `config` and `deps`
// (state machine above, timed with deps.clock, gauge via deps.metrics.setCircuitState).
export function createCircuitBreaker(
  _config: ResilienceConfig['circuit'],
  _deps: CircuitBreakerDeps,
): CircuitBreaker {
  return new AlwaysClosedCircuitBreaker();
}
