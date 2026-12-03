import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { PromMetrics, type CircuitStateValue } from '../../src/observability/index.js';
import {
  TargetCircuitBreaker,
  createCircuitBreaker,
  type CircuitPermit,
} from '../../src/routing/index.js';
import { ManualClock } from '../helpers/clock.js';
import { metricValue } from '../helpers/fixtures.js';

const target = { provider: 'p', model: 'm' };

function setup(failureThreshold = 3, cooldownMs = 1000) {
  const clock = new ManualClock();
  const metrics = new PromMetrics();
  const breaker = new TargetCircuitBreaker({ failureThreshold, cooldownMs }, { clock, metrics });
  const gauge = () => metricValue(metrics, 'gateway_circuit_state', target);
  const acquire = (): CircuitPermit => {
    const permit = breaker.tryAcquire(target);
    if (!permit) throw new Error('expected a permit');
    return permit;
  };
  return { clock, metrics, breaker, gauge, acquire };
}

describe('TargetCircuitBreaker', () => {
  it('is built by createCircuitBreaker and starts closed, publishing the gauge', async () => {
    const metrics = new PromMetrics();
    const breaker = createCircuitBreaker(
      { failureThreshold: 1, cooldownMs: 1 },
      { clock: new ManualClock(), metrics },
    );
    expect(breaker.state(target)).toBe('closed');
    expect(await metricValue(metrics, 'gateway_circuit_state', target)).toBe(0);
  });

  it('opens after failureThreshold consecutive failures; a success resets the count', async () => {
    const { breaker, gauge, acquire } = setup(3);
    acquire().failure();
    acquire().failure();
    acquire().success();
    acquire().failure();
    acquire().failure();
    expect(breaker.state(target)).toBe('closed');
    acquire().failure();
    expect(breaker.state(target)).toBe('open');
    expect(await gauge()).toBe(2);
    expect(breaker.tryAcquire(target)).toBeUndefined();
  });

  it('half-opens after the cooldown and grants exactly one probe', async () => {
    const { clock, breaker, gauge, acquire } = setup(1, 1000);
    acquire().failure();
    clock.advance(999);
    expect(breaker.tryAcquire(target)).toBeUndefined();
    clock.advance(1);
    const probe = breaker.tryAcquire(target);
    expect(probe).toBeDefined();
    expect(breaker.state(target)).toBe('half_open');
    expect(await gauge()).toBe(1);
    expect(breaker.tryAcquire(target)).toBeUndefined();
    expect(breaker.tryAcquire(target)).toBeUndefined();
    probe?.success();
    expect(breaker.state(target)).toBe('closed');
    expect(await gauge()).toBe(0);
  });

  it('re-opens on a failed probe and restarts the cooldown from then', () => {
    const { clock, breaker, acquire } = setup(1, 1000);
    acquire().failure();
    clock.advance(1000);
    clock.advance(500);
    acquire().failure();
    expect(breaker.state(target)).toBe('open');
    clock.advance(999);
    expect(breaker.tryAcquire(target)).toBeUndefined();
    clock.advance(1);
    expect(breaker.tryAcquire(target)).toBeDefined();
  });

  it('a released probe changes nothing but frees the slot for the next caller', () => {
    const { clock, breaker, acquire } = setup(1, 1000);
    acquire().failure();
    clock.advance(1000);
    acquire().release();
    expect(breaker.state(target)).toBe('half_open');
    const next = acquire();
    expect(breaker.tryAcquire(target)).toBeUndefined();
    next.success();
    expect(breaker.state(target)).toBe('closed');
  });

  it('released permits never count as failures', () => {
    const { breaker, acquire } = setup(1);
    for (let i = 0; i < 10; i++) acquire().release();
    expect(breaker.state(target)).toBe('closed');
  });

  it('ignores permits acquired before the last state change', () => {
    const { clock, breaker, acquire } = setup(1, 1000);
    const slow = acquire();
    const slowFailure = acquire();
    acquire().failure();
    expect(breaker.state(target)).toBe('open');
    // A success that was granted while closed must not close the open circuit...
    slow.success();
    expect(breaker.state(target)).toBe('open');
    clock.advance(1000);
    const probe = acquire();
    // ...nor may a late failure decide the half-open probe's outcome.
    slowFailure.failure();
    expect(breaker.state(target)).toBe('half_open');
    probe.success();
    expect(breaker.state(target)).toBe('closed');
  });

  it('settles each permit at most once', () => {
    const { breaker, acquire } = setup(2);
    const permit = acquire();
    permit.failure();
    permit.failure();
    permit.success();
    expect(breaker.state(target)).toBe('closed');
    acquire().failure();
    expect(breaker.state(target)).toBe('open');
  });

  it('keeps one circuit per provider and model', () => {
    const { breaker } = setup(1);
    breaker.tryAcquire({ provider: 'p', model: 'm' })?.failure();
    expect(breaker.state({ provider: 'p', model: 'm' })).toBe('open');
    expect(breaker.state({ provider: 'p', model: 'other' })).toBe('closed');
    expect(breaker.state({ provider: 'other', model: 'm' })).toBe('closed');
  });
});

/**
 * Model-based test: random sequences of acquire / settle / advance are applied both to the
 * breaker and to a direct transcription of the documented state machine, and every observable
 * (permit granted or not, state, gauge) must agree after each step. Independently of the model,
 * no two unsettled probe permits may ever coexist.
 */
describe('TargetCircuitBreaker state machine (model-based)', () => {
  interface ModelPermit {
    probe: boolean;
    epoch: number;
    settled: boolean;
  }
  interface Model {
    state: CircuitStateValue;
    failures: number;
    openedAt: number;
    now: number;
    epoch: number;
    permits: ModelPermit[];
  }
  interface Real {
    breaker: TargetCircuitBreaker;
    clock: ManualClock;
    gauge: () => CircuitStateValue | undefined;
    permits: CircuitPermit[];
  }
  type Outcome = 'success' | 'failure' | 'release';

  function enter(model: Model, state: CircuitStateValue): void {
    model.state = state;
    model.epoch += 1;
    model.failures = 0;
    if (state === 'open') model.openedAt = model.now;
  }

  function check(model: Model, real: Real): void {
    expect(real.breaker.state(target)).toBe(model.state);
    expect(real.gauge()).toBe(model.state);
    const liveProbes = model.permits.filter(
      (p) => p.probe && !p.settled && p.epoch === model.epoch,
    );
    expect(liveProbes.length).toBeLessThanOrEqual(1);
  }

  const property = (threshold: number, cooldown: number) =>
    fc.property(
      fc.array(
        fc.oneof(
          fc.constant({ op: 'acquire' as const }),
          fc.record({
            op: fc.constant('settle' as const),
            index: fc.nat(),
            outcome: fc.constantFrom<Outcome>('success', 'failure', 'release'),
          }),
          fc.record({ op: fc.constant('advance' as const), ms: fc.integer({ min: 0, max: 600 }) }),
        ),
        { maxLength: 80 },
      ),
      (ops) => {
        const clock = new ManualClock(0);
        const metrics = new PromMetrics();
        let gauge: CircuitStateValue | undefined;
        vi.spyOn(metrics, 'setCircuitState').mockImplementation((_labels, state) => {
          gauge = state;
        });
        const real: Real = {
          breaker: new TargetCircuitBreaker(
            { failureThreshold: threshold, cooldownMs: cooldown },
            { clock, metrics },
          ),
          clock,
          gauge: () => gauge,
          permits: [],
        };
        const model: Model = {
          state: 'closed',
          failures: 0,
          openedAt: 0,
          now: 0,
          epoch: 0,
          permits: [],
        };
        // First sight of the target publishes `closed`.
        expect(real.breaker.state(target)).toBe('closed');

        for (const op of ops) {
          if (op.op === 'advance') {
            real.clock.advance(op.ms);
            model.now += op.ms;
          } else if (op.op === 'acquire') {
            if (model.state === 'open' && model.now - model.openedAt >= cooldown) {
              enter(model, 'half_open');
            }
            const probeOut = model.permits.some(
              (p) => p.probe && !p.settled && p.epoch === model.epoch,
            );
            const granted = model.state === 'closed' || (model.state === 'half_open' && !probeOut);
            const permit = real.breaker.tryAcquire(target);
            expect(permit !== undefined).toBe(granted);
            if (permit) {
              real.permits.push(permit);
              model.permits.push({
                probe: model.state === 'half_open',
                epoch: model.epoch,
                settled: false,
              });
            }
          } else if (model.permits.length > 0) {
            const index = op.index % model.permits.length;
            const permit = model.permits[index];
            real.permits[index]?.[op.outcome]();
            if (permit && !permit.settled) {
              permit.settled = true;
              if (permit.epoch === model.epoch) {
                if (permit.probe) {
                  if (op.outcome === 'success') enter(model, 'closed');
                  if (op.outcome === 'failure') enter(model, 'open');
                } else if (op.outcome === 'success') {
                  model.failures = 0;
                } else if (op.outcome === 'failure') {
                  model.failures += 1;
                  if (model.failures >= threshold) enter(model, 'open');
                }
              }
            }
          }
          check(model, real);
        }
      },
    );

  it.each([
    [1, 0],
    [1, 500],
    [3, 1000],
  ])('agrees with the model (threshold %i, cooldown %i ms)', (threshold, cooldown) => {
    fc.assert(property(threshold, cooldown), { numRuns: 300 });
  });
});
