import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ModelConfig } from '../../src/config/index.js';
import type { ChatChunk, ChatRequest, ChatResponse } from '../../src/domain/index.js';
import { GatewayError, UpstreamError, type UpstreamErrorKind } from '../../src/errors.js';
import { NoopTracer, PromMetrics } from '../../src/observability/index.js';
import { ProviderRegistry, type Provider } from '../../src/providers/index.js';
import { ModelRouter, backoffDelay } from '../../src/routing/index.js';
import { ManualClock } from '../helpers/clock.js';

/** [0, 1) as produced by Math.random. */
const unit = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });
const config = fc
  .tuple(fc.integer({ min: 0, max: 10_000 }), fc.integer({ min: 0, max: 60_000 }))
  .map(([a, b]) => ({ backoffBaseMs: Math.min(a, b), backoffMaxMs: Math.max(a, b) }));
const retry = fc.integer({ min: 0, max: 10 });

describe('backoffDelay', () => {
  it('stays within [0, min(max, base * 2^retry)) and is a whole number of ms', () => {
    fc.assert(
      fc.property(retry, config, unit, (n, cfg, r) => {
        const delay = backoffDelay(n, cfg, () => r);
        expect(Number.isInteger(delay)).toBe(true);
        expect(delay).toBeGreaterThanOrEqual(0);
        const ceiling = Math.min(cfg.backoffMaxMs, cfg.backoffBaseMs * 2 ** n);
        // Full jitter: strictly below the ceiling unless the ceiling is 0.
        expect(delay).toBeLessThanOrEqual(Math.max(0, ceiling - 1));
      }),
    );
  });

  it('is monotonic in the random draw', () => {
    fc.assert(
      fc.property(retry, config, unit, unit, (n, cfg, r1, r2) => {
        const [lo, hi] = r1 <= r2 ? [r1, r2] : [r2, r1];
        expect(backoffDelay(n, cfg, () => lo)).toBeLessThanOrEqual(backoffDelay(n, cfg, () => hi));
      }),
    );
  });

  it('waits at least retry-after, but never more than backoffMaxMs', () => {
    fc.assert(
      fc.property(retry, config, unit, fc.nat(1_000_000), (n, cfg, r, hint) => {
        const delay = backoffDelay(n, cfg, () => r, hint);
        expect(delay).toBeLessThanOrEqual(cfg.backoffMaxMs);
        expect(delay).toBeGreaterThanOrEqual(Math.min(hint, cfg.backoffMaxMs));
        expect(delay).toBeGreaterThanOrEqual(backoffDelay(n, cfg, () => r));
      }),
    );
  });

  it('spans the whole jitter range', () => {
    const cfg = { backoffBaseMs: 100, backoffMaxMs: 10_000 };
    expect(backoffDelay(0, cfg, () => 0)).toBe(0);
    expect(backoffDelay(0, cfg, () => 0.999)).toBe(99);
    expect(backoffDelay(3, cfg, () => 0.5)).toBe(400);
    expect(backoffDelay(10, cfg, () => 0.5)).toBe(5000);
  });
});

/**
 * Router retry policy as a property: for any per-attempt script of outcomes on a single target,
 * the router makes exactly as many attempts as the policy allows and ends in the right state.
 */
describe('ModelRouter retry policy (property)', () => {
  type Step = 'ok' | UpstreamErrorKind;
  const step = fc.constantFrom<Step>(
    'ok',
    'timeout',
    'network',
    'rate_limited',
    'server',
    'client',
  );

  class ScriptedProvider implements Provider {
    readonly id = 'p';
    calls = 0;
    constructor(private readonly script: readonly Step[]) {}
    chat(): Promise<ChatResponse> {
      const outcome = this.script[this.calls] ?? 'ok';
      this.calls += 1;
      if (outcome === 'ok') {
        return Promise.resolve({
          content: '',
          finishReason: 'stop',
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        });
      }
      return Promise.reject(new UpstreamError(outcome, 'scripted'));
    }
    chatStream(): AsyncIterable<ChatChunk> {
      throw new Error('unused');
    }
  }

  it('attempts = first success or non-retryable failure, capped at 1 + maxRetries', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { maxLength: 12 }),
        fc.integer({ min: 0, max: 10 }),
        async (script, maxRetries) => {
          const provider = new ScriptedProvider(script);
          const models: ModelConfig[] = [{ alias: 'a', targets: [{ provider: 'p', model: 'm' }] }];
          const router = new ModelRouter({
            models,
            providers: new ProviderRegistry([provider]),
            resilience: {
              timeoutMs: 1000,
              maxRetries,
              backoffBaseMs: 0,
              backoffMaxMs: 0,
              circuit: { failureThreshold: 1000, cooldownMs: 1 },
            },
            clock: new ManualClock(),
            random: () => 0,
            metrics: new PromMetrics(),
            tracer: new NoopTracer(),
          });
          const req: ChatRequest = { model: 'x', messages: [] };
          const result = await router
            .chat('a', req, { signal: new AbortController().signal, requestId: 'r' })
            .then(
              (routed) => ({ ok: true as const, attempts: routed.attempts }),
              (error: unknown) => ({ ok: false as const, error }),
            );

          const outcomes = [...script, 'ok' as const];
          const stop = outcomes.findIndex((s) => s === 'ok' || s === 'client');
          const expectedAttempts = Math.min(stop + 1, maxRetries + 1);
          expect(provider.calls).toBe(expectedAttempts);
          const succeeded = expectedAttempts === stop + 1 && outcomes[stop] === 'ok';
          expect(result.ok).toBe(succeeded);
          if (result.ok) {
            expect(result.attempts).toBe(expectedAttempts);
          } else {
            expect(result.error).toBeInstanceOf(GatewayError);
            expect((result.error as GatewayError).headers['x-gateway-attempts']).toBe(
              String(expectedAttempts),
            );
          }
        },
      ),
    );
  });
});
