import type { ResilienceConfig } from '../config/index.js';
import type { Clock } from '../domain/index.js';
import type { CircuitStateValue, Metrics } from '../observability/index.js';

export interface TargetKey {
  provider: string;
  model: string;
}

/**
 * The right to make one upstream attempt. Exactly one of the three methods takes effect; later
 * calls are ignored, so callers can settle defensively.
 */
export interface CircuitPermit {
  /** The target answered properly. */
  success(): void;
  /** The attempt failed in a way that says something about the target's health. */
  failure(): void;
  /**
   * The attempt ended without a verdict on the target (client abort, a request the upstream
   * rejected as invalid, a bug). Frees a half-open probe slot without changing state.
   */
  release(): void;
}

/**
 * Per-target circuit breaker: `closed → open` after `failureThreshold` consecutive failures,
 * `open → half-open` after `cooldownMs`, and a single half-open probe decides between `closed`
 * and `open`. State changes are reported through `Metrics.setCircuitState`.
 */
export interface CircuitBreaker {
  /** A permit if an attempt may be made now. In half-open state only one probe is out at a time. */
  tryAcquire(target: TargetKey): CircuitPermit | undefined;
  state(target: TargetKey): CircuitStateValue;
}

export interface CircuitBreakerDeps {
  clock: Clock;
  metrics: Metrics;
}

interface Circuit {
  state: CircuitStateValue;
  consecutiveFailures: number;
  openedAt: number;
  probeOut: boolean;
  /**
   * Bumped on every state change. A permit settled under an older generation is stale (it was
   * acquired before the circuit last changed state) and must not move the state machine: a slow
   * request granted while closed must not close a circuit that has since opened.
   */
  generation: number;
}

export class TargetCircuitBreaker implements CircuitBreaker {
  private readonly circuits = new Map<string, Circuit>();

  constructor(
    private readonly config: ResilienceConfig['circuit'],
    private readonly deps: CircuitBreakerDeps,
  ) {}

  tryAcquire(target: TargetKey): CircuitPermit | undefined {
    const circuit = this.circuit(target);
    if (
      circuit.state === 'open' &&
      this.deps.clock.now() - circuit.openedAt >= this.config.cooldownMs
    ) {
      this.transition(target, circuit, 'half_open');
    }
    switch (circuit.state) {
      case 'open':
        return undefined;
      case 'half_open':
        if (circuit.probeOut) return undefined;
        circuit.probeOut = true;
        return this.permit(target, circuit, true);
      case 'closed':
        return this.permit(target, circuit, false);
    }
  }

  state(target: TargetKey): CircuitStateValue {
    return this.circuit(target).state;
  }

  private permit(target: TargetKey, circuit: Circuit, probe: boolean): CircuitPermit {
    const generation = circuit.generation;
    let settled = false;
    const settle = (outcome: 'success' | 'failure' | 'release'): void => {
      if (settled) return;
      settled = true;
      if (circuit.generation !== generation) return;
      if (probe) {
        circuit.probeOut = false;
        if (outcome === 'success') this.transition(target, circuit, 'closed');
        else if (outcome === 'failure') this.transition(target, circuit, 'open');
        return;
      }
      if (outcome === 'success') {
        circuit.consecutiveFailures = 0;
      } else if (outcome === 'failure') {
        circuit.consecutiveFailures += 1;
        if (circuit.consecutiveFailures >= this.config.failureThreshold) {
          this.transition(target, circuit, 'open');
        }
      }
    };
    return {
      success: () => {
        settle('success');
      },
      failure: () => {
        settle('failure');
      },
      release: () => {
        settle('release');
      },
    };
  }

  private transition(target: TargetKey, circuit: Circuit, state: CircuitStateValue): void {
    circuit.state = state;
    circuit.generation += 1;
    circuit.probeOut = false;
    circuit.consecutiveFailures = 0;
    if (state === 'open') circuit.openedAt = this.deps.clock.now();
    this.deps.metrics.setCircuitState(target, state);
  }

  private circuit(target: TargetKey): Circuit {
    // NUL cannot occur in a provider id, so the key is unambiguous.
    const key = `${target.provider}\u0000${target.model}`;
    let circuit = this.circuits.get(key);
    if (!circuit) {
      circuit = {
        state: 'closed',
        consecutiveFailures: 0,
        openedAt: 0,
        probeOut: false,
        generation: 0,
      };
      this.circuits.set(key, circuit);
      this.deps.metrics.setCircuitState(target, 'closed');
    }
    return circuit;
  }
}

export function createCircuitBreaker(
  config: ResilienceConfig['circuit'],
  deps: CircuitBreakerDeps,
): CircuitBreaker {
  return new TargetCircuitBreaker(config, deps);
}
