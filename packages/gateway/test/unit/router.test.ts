import { describe, expect, it } from 'vitest';
import type { ModelConfig, ResilienceConfig } from '../../src/config/index.js';
import type { ChatChunk, ChatRequest, ChatResponse, RandomSource } from '../../src/domain/index.js';
import { GatewayError, UpstreamError, type UpstreamErrorKind } from '../../src/errors.js';
import { NoopTracer, PromMetrics } from '../../src/observability/index.js';
import { ProviderRegistry, type CallContext, type Provider } from '../../src/providers/index.js';
import {
  ModelRouter,
  TargetCircuitBreaker,
  type CircuitBreaker,
  type CircuitPermit,
  type TargetKey,
} from '../../src/routing/index.js';
import { ManualClock, flushMicrotasks } from '../helpers/clock.js';
import { metricValue } from '../helpers/fixtures.js';

const baseResilience: ResilienceConfig = {
  timeoutMs: 1000,
  maxRetries: 2,
  backoffBaseMs: 100,
  backoffMaxMs: 1000,
  circuit: { failureThreshold: 5, cooldownMs: 1000 },
};

const response: ChatResponse = {
  content: 'ok',
  finishReason: 'stop',
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
};

type Behaviour =
  | { kind: 'ok' }
  | { kind: 'fail'; error: UpstreamErrorKind; retryAfterMs?: number }
  | { kind: 'hang' }
  | { kind: 'crash' }
  /** Waits until `release` is called on the provider. */
  | { kind: 'gate' };

const ok: Behaviour = { kind: 'ok' };
const fail = (error: UpstreamErrorKind, retryAfterMs?: number): Behaviour => ({
  kind: 'fail',
  error,
  ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
});

/**
 * A scripted provider that records what it was called with. Each call consumes the next
 * behaviour; the last one repeats.
 */
class FakeProvider implements Provider {
  readonly calls: { req: ChatRequest; signal: AbortSignal }[] = [];
  /** For streams: what happens after the first delta. */
  afterFirst: 'complete' | 'fail' | 'hang' = 'complete';
  private gates: (() => void)[] = [];

  constructor(
    readonly id: string,
    private readonly script: Behaviour[],
  ) {}

  async chat(req: ChatRequest, ctx: CallContext): Promise<ChatResponse> {
    const behaviour = this.next();
    this.calls.push({ req, signal: ctx.signal });
    await this.behave(behaviour, ctx.signal);
    return { ...response, content: `${this.id}:${req.model}` };
  }

  async *chatStream(req: ChatRequest, ctx: CallContext): AsyncIterable<ChatChunk> {
    const behaviour = this.next();
    this.calls.push({ req, signal: ctx.signal });
    await this.behave(behaviour, ctx.signal);
    yield { type: 'delta', content: 'first' };
    if (this.afterFirst === 'fail') throw new UpstreamError('server', 'mid-stream');
    if (this.afterFirst === 'hang') await untilAborted(ctx.signal);
    yield { type: 'delta', content: 'second' };
    yield { type: 'done', finishReason: 'stop', usage: response.usage };
  }

  release(): void {
    for (const open of this.gates.splice(0)) open();
  }

  private next(): Behaviour {
    const behaviour = this.script.length > 1 ? this.script.shift() : this.script[0];
    if (!behaviour) throw new Error('empty script');
    return behaviour;
  }

  private async behave(behaviour: Behaviour, signal: AbortSignal): Promise<void> {
    switch (behaviour.kind) {
      case 'ok':
        return;
      case 'fail':
        throw new UpstreamError(behaviour.error, 'scripted failure', {
          status: 500,
          ...(behaviour.retryAfterMs === undefined ? {} : { retryAfterMs: behaviour.retryAfterMs }),
        });
      case 'hang':
        return untilAborted(signal);
      case 'crash':
        throw new TypeError('bug in adapter');
      case 'gate':
        return new Promise((resolve) => this.gates.push(resolve));
    }
  }
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(new DOMException('aborted', 'AbortError'));
    });
  });
}

interface SetupOptions {
  breaker?: CircuitBreaker;
  resilience?: Partial<ResilienceConfig>;
  random?: RandomSource;
}

function setup(providers: FakeProvider[], targets: [string, string][], options: SetupOptions = {}) {
  const clock = new ManualClock();
  const metrics = new PromMetrics();
  const models: ModelConfig[] = [
    { alias: 'chat', targets: targets.map(([provider, model]) => ({ provider, model })) },
  ];
  const resilience = { ...baseResilience, ...options.resilience };
  const router = new ModelRouter({
    models,
    providers: new ProviderRegistry(providers),
    resilience,
    clock,
    random: options.random ?? (() => 0),
    metrics,
    tracer: new NoopTracer(),
    ...(options.breaker ? { circuitBreaker: options.breaker } : {}),
  });
  return { router, clock, metrics };
}

const req: ChatRequest = { model: 'ignored', messages: [{ role: 'user', content: 'hi' }] };
const ctx = (signal = new AbortController().signal): CallContext => ({ signal, requestId: 'r' });
const twoTargets: [string, string][] = [
  ['a', 'ma'],
  ['b', 'mb'],
];

async function rejection(promise: Promise<unknown>): Promise<GatewayError> {
  const error = await promise.catch((e: unknown) => e);
  if (!(error instanceof GatewayError))
    throw new Error(`expected GatewayError, got ${String(error)}`);
  return error;
}

function attemptsMetric(metrics: PromMetrics, provider: string, outcome: string) {
  return metricValue(metrics, 'gateway_upstream_attempts_total', { provider, outcome });
}

/** A breaker double that records how each permit was settled. */
function recordingBreaker(allow: (t: TargetKey) => boolean) {
  const events: string[] = [];
  const breaker: CircuitBreaker = {
    tryAcquire: (t): CircuitPermit | undefined =>
      allow(t)
        ? {
            success: () => events.push(`success:${t.provider}`),
            failure: () => events.push(`failure:${t.provider}`),
            release: () => events.push(`release:${t.provider}`),
          }
        : undefined,
    state: () => 'closed',
  };
  return { breaker, events };
}

describe('ModelRouter.chat', () => {
  it('routes to the first target with its upstream model and reports metadata', async () => {
    const a = new FakeProvider('a', [ok]);
    const { router, metrics } = setup([a], [['a', 'model-a']]);
    const routed = await router.chat('chat', req, ctx());
    expect(routed).toEqual({
      result: { ...response, content: 'a:model-a' },
      providerId: 'a',
      upstreamModel: 'model-a',
      attempts: 1,
    });
    expect(a.calls[0]?.req.model).toBe('model-a');
    expect(await attemptsMetric(metrics, 'a', 'success')).toBe(1);
  });

  it('knows its aliases and rejects unknown ones', async () => {
    const { router } = setup([new FakeProvider('a', [ok])], [['a', 'm']]);
    expect(router.hasAlias('chat')).toBe(true);
    expect(router.hasAlias('other')).toBe(false);
    expect((await rejection(router.chat('other', req, ctx()))).code).toBe('model_not_found');
  });

  it('falls back to the next target once retries on the first are exhausted', async () => {
    const a = new FakeProvider('a', [fail('server')]);
    const b = new FakeProvider('b', [ok]);
    const { router, metrics } = setup([a, b], twoTargets);
    const routed = await router.chat('chat', req, ctx());
    expect(routed).toMatchObject({ providerId: 'b', upstreamModel: 'mb', attempts: 4 });
    expect(a.calls).toHaveLength(3);
    expect(await attemptsMetric(metrics, 'a', 'server')).toBe(3);
    expect(await attemptsMetric(metrics, 'b', 'success')).toBe(1);
  });

  it('neither retries nor falls back on a client error', async () => {
    const a = new FakeProvider('a', [fail('client')]);
    const b = new FakeProvider('b', [ok]);
    const { router } = setup([a, b], twoTargets);
    const error = await rejection(router.chat('chat', req, ctx()));
    expect(error.code).toBe('upstream_error');
    expect(error.headers).toEqual({ 'x-gateway-attempts': '1' });
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(0);
  });

  it.each(['auth', 'not_found'] as const)(
    'does not retry a target-specific %s error but falls back to the next target',
    async (kind) => {
      const a = new FakeProvider('a', [fail(kind)]);
      const b = new FakeProvider('b', [ok]);
      const { breaker, events } = recordingBreaker(() => true);
      const { router, metrics } = setup([a, b], twoTargets, { breaker });
      const routed = await router.chat('chat', req, ctx());
      expect(routed).toMatchObject({ providerId: 'b', attempts: 2 });
      expect(a.calls).toHaveLength(1);
      // A target whose credential or model is rejected is unhealthy for every request.
      expect(events).toEqual(['failure:a', 'success:b']);
      expect(await attemptsMetric(metrics, 'a', kind)).toBe(1);
    },
  );

  it('falls back past a target-specific error but still stops at a client error', async () => {
    const providers = [
      new FakeProvider('a', [fail('auth')]),
      new FakeProvider('b', [fail('client')]),
      new FakeProvider('c', [ok]),
    ];
    const { router } = setup(
      providers,
      providers.map((p) => [p.id, 'm']),
    );
    const error = await rejection(router.chat('chat', req, ctx()));
    expect(error.code).toBe('upstream_error');
    expect(error.headers['x-gateway-attempts']).toBe('2');
    expect(providers[2]?.calls).toHaveLength(0);
  });

  it.each([
    [['timeout', 'timeout'], 'upstream_timeout'],
    [['network', 'network'], 'upstream_unavailable'],
    [['server', 'server'], 'upstream_error'],
    [['network', 'timeout'], 'upstream_error'],
    [['rate_limited', 'network'], 'upstream_error'],
  ] as const)('maps exhausted failures %j to %s', async (kinds, code) => {
    const providers = kinds.map((k, i) => new FakeProvider(`p${i}`, [fail(k)]));
    const { router } = setup(
      providers,
      providers.map((p) => [p.id, 'm']),
    );
    const error = await rejection(router.chat('chat', req, ctx()));
    expect(error.code).toBe(code);
    expect(error.headers['x-gateway-attempts']).toBe('6');
    // Only a safe summary of each failure is kept, for the operator log.
    expect(error.cause).toEqual(
      kinds.map((kind, i) => ({
        provider: `p${i}`,
        model: 'm',
        kind,
        status: 500,
        detail: 'scripted failure',
      })),
    );
  });

  it('times out an attempt using the injected clock and falls back', async () => {
    const a = new FakeProvider('a', [{ kind: 'hang' }]);
    const b = new FakeProvider('b', [ok]);
    const { router, clock, metrics } = setup([a, b], twoTargets, {
      resilience: { maxRetries: 0 },
    });
    const pending = router.chat('chat', req, ctx());
    await flushMicrotasks();
    clock.advance(999);
    await flushMicrotasks();
    expect(b.calls).toHaveLength(0);
    clock.advance(1);
    await expect(pending).resolves.toMatchObject({ providerId: 'b', attempts: 2 });
    expect(a.calls[0]?.signal.aborted).toBe(true);
    expect(clock.pendingTimers).toBe(0);
    expect(await attemptsMetric(metrics, 'a', 'timeout')).toBe(1);
  });

  it('passes a client abort through without retrying or falling back', async () => {
    const a = new FakeProvider('a', [{ kind: 'hang' }]);
    const b = new FakeProvider('b', [ok]);
    const { breaker, events } = recordingBreaker(() => true);
    const { router, clock } = setup([a, b], twoTargets, { breaker });
    const controller = new AbortController();
    const pending = router.chat('chat', req, ctx(controller.signal));
    await flushMicrotasks();
    const reason = new Error('client gone');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(0);
    // A client abort says nothing about the target.
    expect(events).toEqual(['release:a']);
    expect(clock.pendingTimers).toBe(0);
  });

  it('propagates non-upstream errors (bugs) unchanged, without blaming the target', async () => {
    const { breaker, events } = recordingBreaker(() => true);
    const { router } = setup([new FakeProvider('a', [{ kind: 'crash' }])], [['a', 'm']], {
      breaker,
    });
    await expect(router.chat('chat', req, ctx())).rejects.toBeInstanceOf(TypeError);
    expect(events).toEqual(['release:a']);
  });

  it('skips targets whose circuit is open and reports them as unavailable', async () => {
    const a = new FakeProvider('a', [ok]);
    const b = new FakeProvider('b', [ok]);
    const { breaker, events } = recordingBreaker((t) => t.provider !== 'a');
    const { router, metrics } = setup([a, b], twoTargets, { breaker });
    await expect(router.chat('chat', req, ctx())).resolves.toMatchObject({
      providerId: 'b',
      attempts: 1,
    });
    expect(a.calls).toHaveLength(0);
    expect(events).toEqual(['success:b']);
    expect(await attemptsMetric(metrics, 'a', 'circuit_open')).toBe(1);

    const allOpen = setup([a], [['a', 'ma']], { breaker: recordingBreaker(() => false).breaker });
    const error = await rejection(allOpen.router.chat('chat', req, ctx()));
    expect(error.code).toBe('upstream_unavailable');
    expect(error.headers['x-gateway-attempts']).toBe('0');
  });
});

describe('ModelRouter retries', () => {
  it('retries the same target and succeeds without falling back', async () => {
    const a = new FakeProvider('a', [fail('server'), fail('network'), ok]);
    const b = new FakeProvider('b', [ok]);
    const { router, metrics } = setup([a, b], twoTargets);
    await expect(router.chat('chat', req, ctx())).resolves.toMatchObject({
      providerId: 'a',
      attempts: 3,
    });
    expect(b.calls).toHaveLength(0);
    expect(await attemptsMetric(metrics, 'a', 'server')).toBe(1);
    expect(await attemptsMetric(metrics, 'a', 'network')).toBe(1);
    expect(await attemptsMetric(metrics, 'a', 'success')).toBe(1);
  });

  it('waits a full-jitter exponential backoff on the injected clock between attempts', async () => {
    const a = new FakeProvider('a', [fail('server'), fail('server'), ok]);
    // random 0.5: first retry waits 0.5 * 100 = 50 ms, second 0.5 * 200 = 100 ms.
    const { router, clock } = setup([a], [['a', 'ma']], { random: () => 0.5 });
    const pending = router.chat('chat', req, ctx());
    await flushMicrotasks();
    expect(a.calls).toHaveLength(1);
    clock.advance(49);
    await flushMicrotasks();
    expect(a.calls).toHaveLength(1);
    clock.advance(1);
    await flushMicrotasks();
    expect(a.calls).toHaveLength(2);
    clock.advance(99);
    await flushMicrotasks();
    expect(a.calls).toHaveLength(2);
    clock.advance(1);
    await expect(pending).resolves.toMatchObject({ providerId: 'a', attempts: 3 });
  });

  it.each([
    [700, 700],
    [5000, 1000],
  ])('honours retry-after %i ms, capped at backoffMaxMs (waits %i ms)', async (hint, wait) => {
    const a = new FakeProvider('a', [fail('rate_limited', hint), ok]);
    const { router, clock } = setup([a], [['a', 'ma']]);
    const pending = router.chat('chat', req, ctx());
    await flushMicrotasks();
    clock.advance(wait - 1);
    await flushMicrotasks();
    expect(a.calls).toHaveLength(1);
    clock.advance(1);
    await expect(pending).resolves.toMatchObject({ attempts: 2 });
  });

  it('makes a single attempt per target when maxRetries is 0', async () => {
    const a = new FakeProvider('a', [fail('server')]);
    const b = new FakeProvider('b', [fail('server')]);
    const { router } = setup([a, b], twoTargets, { resilience: { maxRetries: 0 } });
    const error = await rejection(router.chat('chat', req, ctx()));
    expect(error.headers['x-gateway-attempts']).toBe('2');
  });

  it('stops waiting and gives up when the client disconnects during backoff', async () => {
    const a = new FakeProvider('a', [fail('server'), ok]);
    const b = new FakeProvider('b', [ok]);
    const { router, clock } = setup([a, b], twoTargets, { random: () => 0.99 });
    const controller = new AbortController();
    const pending = router.chat('chat', req, ctx(controller.signal));
    await flushMicrotasks();
    expect(clock.pendingTimers).toBe(1);
    const reason = new Error('client gone');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(0);
    expect(clock.pendingTimers).toBe(0);
  });

  it('stops retrying a target as soon as its circuit opens, then falls back', async () => {
    const a = new FakeProvider('a', [fail('server')]);
    const b = new FakeProvider('b', [ok]);
    const { router, metrics } = setup([a, b], twoTargets, {
      resilience: { maxRetries: 5, circuit: { failureThreshold: 2, cooldownMs: 1000 } },
    });
    await expect(router.chat('chat', req, ctx())).resolves.toMatchObject({
      providerId: 'b',
      attempts: 3,
    });
    expect(a.calls).toHaveLength(2);
    expect(await metricValue(metrics, 'gateway_circuit_state', { provider: 'a' })).toBe(2);
  });
});

describe('ModelRouter with the real circuit breaker', () => {
  const circuit = { failureThreshold: 2, cooldownMs: 1000 };

  it('opens after consecutive failures, skips the target, then probes after the cooldown', async () => {
    const a = new FakeProvider('a', [fail('server'), fail('server'), ok]);
    const b = new FakeProvider('b', [ok]);
    const { router, clock, metrics } = setup([a, b], twoTargets, {
      resilience: { maxRetries: 0, circuit },
    });
    const state = () => metricValue(metrics, 'gateway_circuit_state', { provider: 'a' });

    await router.chat('chat', req, ctx());
    expect(await state()).toBe(0);
    await router.chat('chat', req, ctx());
    expect(await state()).toBe(2);

    // Open: `a` is not called at all.
    await expect(router.chat('chat', req, ctx())).resolves.toMatchObject({ attempts: 1 });
    expect(a.calls).toHaveLength(2);
    expect(await attemptsMetric(metrics, 'a', 'circuit_open')).toBe(1);

    clock.advance(1000);
    await expect(router.chat('chat', req, ctx())).resolves.toMatchObject({ providerId: 'a' });
    expect(await state()).toBe(0);
  });

  it('lets exactly one probe through while half-open, even under concurrent requests', async () => {
    const a = new FakeProvider('a', [fail('server'), fail('server'), { kind: 'gate' }]);
    const b = new FakeProvider('b', [ok]);
    const { router, clock, metrics } = setup([a, b], twoTargets, {
      resilience: { maxRetries: 0, circuit },
    });
    await router.chat('chat', req, ctx());
    await router.chat('chat', req, ctx());
    clock.advance(1000);

    const probe = router.chat('chat', req, ctx());
    const others = [router.chat('chat', req, ctx()), router.chat('chat', req, ctx())];
    await expect(Promise.all(others)).resolves.toMatchObject([
      { providerId: 'b' },
      { providerId: 'b' },
    ]);
    expect(await metricValue(metrics, 'gateway_circuit_state', { provider: 'a' })).toBe(1);
    expect(a.calls).toHaveLength(3);

    a.release();
    await expect(probe).resolves.toMatchObject({ providerId: 'a' });
    expect(await metricValue(metrics, 'gateway_circuit_state', { provider: 'a' })).toBe(0);
  });

  it('does not count client errors or client aborts as failures', async () => {
    const a = new FakeProvider('a', [fail('client'), fail('client'), { kind: 'hang' }]);
    const { router, metrics } = setup([a], [['a', 'ma']], {
      resilience: { maxRetries: 0, circuit: { failureThreshold: 1, cooldownMs: 1000 } },
    });
    await rejection(router.chat('chat', req, ctx()));
    await rejection(router.chat('chat', req, ctx()));
    const controller = new AbortController();
    const pending = router.chat('chat', req, ctx(controller.signal));
    await flushMicrotasks();
    controller.abort(new Error('gone'));
    await pending.catch(() => undefined);
    expect(await metricValue(metrics, 'gateway_circuit_state', { provider: 'a' })).toBe(0);
    expect(a.calls).toHaveLength(3);
  });
});

describe('ModelRouter with the real circuit breaker: misconfigured targets', () => {
  it('opens the circuit of a target that keeps rejecting the credential, then probes it', async () => {
    const a = new FakeProvider('a', [fail('auth'), fail('auth'), ok]);
    const b = new FakeProvider('b', [ok]);
    const { router, clock, metrics } = setup([a, b], twoTargets, {
      resilience: { circuit: { failureThreshold: 2, cooldownMs: 1000 } },
    });
    await router.chat('chat', req, ctx());
    await router.chat('chat', req, ctx());
    expect(await metricValue(metrics, 'gateway_circuit_state', { provider: 'a' })).toBe(2);
    // While open, requests go straight to the fallback without calling the rejected target.
    await expect(router.chat('chat', req, ctx())).resolves.toMatchObject({
      providerId: 'b',
      attempts: 1,
    });
    expect(a.calls).toHaveLength(2);
    // Once the credential is fixed, the half-open probe closes the circuit again.
    clock.advance(1000);
    await expect(router.chat('chat', req, ctx())).resolves.toMatchObject({ providerId: 'a' });
    expect(await metricValue(metrics, 'gateway_circuit_state', { provider: 'a' })).toBe(0);
  });
});

describe('ModelRouter.chatStream', () => {
  async function drain(stream: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
    const chunks: ChatChunk[] = [];
    for await (const c of stream) chunks.push(c);
    return chunks;
  }

  it('resolves after the first chunk and yields the whole stream', async () => {
    const a = new FakeProvider('a', [ok]);
    const { router, metrics } = setup([a], [['a', 'ma']]);
    const routed = await router.chatStream('chat', req, ctx());
    expect(routed).toMatchObject({ providerId: 'a', upstreamModel: 'ma', attempts: 1 });
    // The attempt's verdict waits for the end of the stream.
    expect(await attemptsMetric(metrics, 'a', 'success')).toBeUndefined();
    const chunks = await drain(routed.result);
    expect(chunks.map((c) => c.type)).toEqual(['delta', 'delta', 'done']);
    expect(await attemptsMetric(metrics, 'a', 'success')).toBe(1);
  });

  it('retries and then falls back before the first chunk', async () => {
    const a = new FakeProvider('a', [fail('network')]);
    const b = new FakeProvider('b', [ok]);
    const { router } = setup([a, b], twoTargets);
    const routed = await router.chatStream('chat', req, ctx());
    expect(routed).toMatchObject({ providerId: 'b', attempts: 4 });
  });

  it('falls back on a target-specific error before the first chunk', async () => {
    const a = new FakeProvider('a', [fail('not_found')]);
    const b = new FakeProvider('b', [ok]);
    const { router } = setup([a, b], twoTargets);
    const routed = await router.chatStream('chat', req, ctx());
    expect(routed).toMatchObject({ providerId: 'b', attempts: 2 });
    expect(a.calls).toHaveLength(1);
  });

  it('rejects with the mapped error when every target fails before the first chunk', async () => {
    const a = new FakeProvider('a', [fail('timeout')]);
    const { router } = setup([a], [['a', 'ma']]);
    expect((await rejection(router.chatStream('chat', req, ctx()))).code).toBe('upstream_timeout');
  });

  it('bounds the time to the first chunk with the attempt timeout', async () => {
    const a = new FakeProvider('a', [{ kind: 'hang' }, ok]);
    const { router, clock } = setup([a], [['a', 'ma']]);
    const pending = router.chatStream('chat', req, ctx());
    await flushMicrotasks();
    clock.advance(1000);
    await expect(pending).resolves.toMatchObject({ attempts: 2 });
    expect(a.calls[0]?.signal.aborted).toBe(true);
  });

  it('ends the stream with a GatewayError on a failure after the first chunk', async () => {
    const a = new FakeProvider('a', [ok]);
    a.afterFirst = 'fail';
    const b = new FakeProvider('b', [ok]);
    const { breaker, events } = recordingBreaker(() => true);
    const { router, metrics } = setup([a, b], twoTargets, { breaker });
    const routed = await router.chatStream('chat', req, ctx());
    const seen: ChatChunk[] = [];
    const error = await (async () => {
      for await (const c of routed.result) seen.push(c);
    })().catch((e: unknown) => e);
    expect(seen).toEqual([{ type: 'delta', content: 'first' }]);
    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).code).toBe('upstream_error');
    expect((error as GatewayError).cause).toEqual([
      { provider: 'a', model: 'ma', kind: 'server', detail: 'mid-stream' },
    ]);
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(0);
    // One attempt, one verdict: the stream failed.
    expect(events).toEqual(['failure:a']);
    expect(await attemptsMetric(metrics, 'a', 'success')).toBeUndefined();
    expect(await attemptsMetric(metrics, 'a', 'server')).toBe(1);
  });

  it('applies the timeout as an idle timeout between chunks', async () => {
    const a = new FakeProvider('a', [ok]);
    a.afterFirst = 'hang';
    const { router, clock } = setup([a], [['a', 'ma']]);
    const routed = await router.chatStream('chat', req, ctx());
    const iterator = routed.result[Symbol.asyncIterator]();
    await iterator.next();
    const next = iterator.next();
    await flushMicrotasks();
    clock.advance(999);
    await flushMicrotasks();
    expect(a.calls[0]?.signal.aborted).toBe(false);
    clock.advance(1);
    const error = await next.catch((e: unknown) => e);
    expect((error as GatewayError).code).toBe('upstream_timeout');
    expect(a.calls[0]?.signal.aborted).toBe(true);
  });

  it('does not count time spent by a slow consumer against the timeout', async () => {
    const a = new FakeProvider('a', [ok]);
    const { router, clock } = setup([a], [['a', 'ma']]);
    const routed = await router.chatStream('chat', req, ctx());
    // The first chunk is in hand; the consumer takes longer than the timeout to start reading.
    expect(clock.pendingTimers).toBe(0);
    clock.advance(5000);
    const iterator = routed.result[Symbol.asyncIterator]();
    await iterator.next();
    // ...and again between chunks.
    clock.advance(5000);
    const rest: ChatChunk[] = [];
    for (let r = await iterator.next(); !r.done; r = await iterator.next()) rest.push(r.value);
    expect(rest.map((c) => c.type)).toEqual(['delta', 'done']);
    expect(a.calls[0]?.signal.aborted).toBe(false);
  });

  it('aborts the upstream when the consumer stops early, without blaming the target', async () => {
    const a = new FakeProvider('a', [ok]);
    const { breaker, events } = recordingBreaker(() => true);
    const { router, clock } = setup([a], [['a', 'ma']], { breaker });
    const routed = await router.chatStream('chat', req, ctx());
    for await (const chunk of routed.result) {
      expect(chunk.type).toBe('delta');
      break;
    }
    expect(a.calls[0]?.signal.aborted).toBe(true);
    expect(clock.pendingTimers).toBe(0);
    expect(events).toEqual(['release:a']);
  });

  it('passes a client abort mid-stream through unchanged', async () => {
    const a = new FakeProvider('a', [ok]);
    a.afterFirst = 'hang';
    const { router } = setup([a], [['a', 'ma']]);
    const controller = new AbortController();
    const routed = await router.chatStream('chat', req, ctx(controller.signal));
    const iterator = routed.result[Symbol.asyncIterator]();
    await iterator.next();
    const next = iterator.next();
    const reason = new Error('client gone');
    controller.abort(reason);
    await expect(next).rejects.toBe(reason);
  });

  it('holds the half-open probe until the stream ends, then closes the circuit', async () => {
    const clock = new ManualClock();
    const metrics = new PromMetrics();
    const breaker = new TargetCircuitBreaker(
      { failureThreshold: 1, cooldownMs: 0 },
      { clock, metrics },
    );
    const target = { provider: 'a', model: 'ma' };
    breaker.tryAcquire(target)?.failure();
    const a = new FakeProvider('a', [ok]);
    const { router } = setup([a], [['a', 'ma']], { breaker });
    const routed = await router.chatStream('chat', req, ctx());
    expect(breaker.state(target)).toBe('half_open');
    expect(breaker.tryAcquire(target)).toBeUndefined();
    await drain(routed.result);
    expect(breaker.state(target)).toBe('closed');
  });
});
