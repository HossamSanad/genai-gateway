import { describe, expect, it } from 'vitest';
import type { ModelConfig, ResilienceConfig } from '../../src/config/index.js';
import type { ChatChunk, ChatRequest, ChatResponse } from '../../src/domain/index.js';
import { GatewayError, UpstreamError, type UpstreamErrorKind } from '../../src/errors.js';
import { NoopTracer, PromMetrics } from '../../src/observability/index.js';
import { ProviderRegistry, type CallContext, type Provider } from '../../src/providers/index.js';
import { ModelRouter, type CircuitBreaker, type TargetKey } from '../../src/routing/index.js';
import { ManualClock, flushMicrotasks } from '../helpers/clock.js';
import { metricValue } from '../helpers/fixtures.js';

const resilience: ResilienceConfig = {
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
  | { kind: 'fail'; error: UpstreamErrorKind }
  | { kind: 'hang' }
  | { kind: 'crash' };

/** A scripted provider that records what it was called with. */
class FakeProvider implements Provider {
  readonly calls: { req: ChatRequest; signal: AbortSignal }[] = [];
  /** For streams: chunks before `afterFirst` is applied. */
  afterFirst: 'complete' | 'fail' | 'hang' = 'complete';

  constructor(
    readonly id: string,
    private readonly behaviour: Behaviour,
  ) {}

  async chat(req: ChatRequest, ctx: CallContext): Promise<ChatResponse> {
    this.calls.push({ req, signal: ctx.signal });
    await this.behave(ctx.signal);
    return { ...response, content: `${this.id}:${req.model}` };
  }

  async *chatStream(req: ChatRequest, ctx: CallContext): AsyncIterable<ChatChunk> {
    this.calls.push({ req, signal: ctx.signal });
    await this.behave(ctx.signal);
    yield { type: 'delta', content: 'first' };
    if (this.afterFirst === 'fail') throw new UpstreamError('server', 'mid-stream');
    if (this.afterFirst === 'hang') await untilAborted(ctx.signal);
    yield { type: 'delta', content: 'second' };
    yield { type: 'done', finishReason: 'stop', usage: response.usage };
  }

  private async behave(signal: AbortSignal): Promise<void> {
    switch (this.behaviour.kind) {
      case 'ok':
        return;
      case 'fail':
        throw new UpstreamError(this.behaviour.error, 'scripted failure', { status: 500 });
      case 'hang':
        return untilAborted(signal);
      case 'crash':
        throw new TypeError('bug in adapter');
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

function setup(providers: FakeProvider[], targets: [string, string][], breaker?: CircuitBreaker) {
  const clock = new ManualClock();
  const metrics = new PromMetrics();
  const models: ModelConfig[] = [
    { alias: 'chat', targets: targets.map(([provider, model]) => ({ provider, model })) },
  ];
  const router = new ModelRouter({
    models,
    providers: new ProviderRegistry(providers),
    resilience,
    clock,
    random: () => 0.5,
    metrics,
    tracer: new NoopTracer(),
    ...(breaker ? { circuitBreaker: breaker } : {}),
  });
  return { router, clock, metrics };
}

const req: ChatRequest = { model: 'ignored', messages: [{ role: 'user', content: 'hi' }] };
const ctx = (signal = new AbortController().signal): CallContext => ({ signal, requestId: 'r' });

async function rejection(promise: Promise<unknown>): Promise<GatewayError> {
  const error = await promise.catch((e: unknown) => e);
  if (!(error instanceof GatewayError))
    throw new Error(`expected GatewayError, got ${String(error)}`);
  return error;
}

describe('ModelRouter.chat', () => {
  it('routes to the first target with its upstream model and reports metadata', async () => {
    const a = new FakeProvider('a', { kind: 'ok' });
    const { router, metrics } = setup([a], [['a', 'model-a']]);
    const routed = await router.chat('chat', req, ctx());
    expect(routed).toEqual({
      result: { ...response, content: 'a:model-a' },
      providerId: 'a',
      upstreamModel: 'model-a',
      attempts: 1,
    });
    expect(a.calls[0]?.req.model).toBe('model-a');
    expect(
      await metricValue(metrics, 'gateway_upstream_attempts_total', {
        provider: 'a',
        outcome: 'success',
      }),
    ).toBe(1);
  });

  it('knows its aliases and rejects unknown ones', async () => {
    const { router } = setup([new FakeProvider('a', { kind: 'ok' })], [['a', 'm']]);
    expect(router.hasAlias('chat')).toBe(true);
    expect(router.hasAlias('other')).toBe(false);
    expect((await rejection(router.chat('other', req, ctx()))).code).toBe('model_not_found');
  });

  it('falls back to the next target on a retryable failure', async () => {
    const a = new FakeProvider('a', { kind: 'fail', error: 'server' });
    const b = new FakeProvider('b', { kind: 'ok' });
    const { router, metrics } = setup(
      [a, b],
      [
        ['a', 'ma'],
        ['b', 'mb'],
      ],
    );
    const routed = await router.chat('chat', req, ctx());
    expect(routed).toMatchObject({ providerId: 'b', upstreamModel: 'mb', attempts: 2 });
    expect(
      await metricValue(metrics, 'gateway_upstream_attempts_total', {
        provider: 'a',
        outcome: 'server',
      }),
    ).toBe(1);
  });

  it('does not fall back on a client error', async () => {
    const a = new FakeProvider('a', { kind: 'fail', error: 'client' });
    const b = new FakeProvider('b', { kind: 'ok' });
    const { router } = setup(
      [a, b],
      [
        ['a', 'ma'],
        ['b', 'mb'],
      ],
    );
    const error = await rejection(router.chat('chat', req, ctx()));
    expect(error.code).toBe('upstream_error');
    expect(error.headers).toEqual({ 'x-gateway-attempts': '1' });
    expect(b.calls).toHaveLength(0);
  });

  it.each([
    [['timeout', 'timeout'], 'upstream_timeout'],
    [['network', 'network'], 'upstream_unavailable'],
    [['server', 'server'], 'upstream_error'],
    [['network', 'timeout'], 'upstream_error'],
    [['rate_limited', 'network'], 'upstream_error'],
  ] as const)('maps exhausted failures %j to %s', async (kinds, code) => {
    const providers = kinds.map((k, i) => new FakeProvider(`p${i}`, { kind: 'fail', error: k }));
    const { router } = setup(
      providers,
      providers.map((p) => [p.id, 'm']),
    );
    const error = await rejection(router.chat('chat', req, ctx()));
    expect(error.code).toBe(code);
    expect(error.headers['x-gateway-attempts']).toBe('2');
    // Only a safe summary of each failure is kept, for the operator log.
    expect(error.cause).toEqual(
      kinds.map((kind, i) => ({ provider: `p${i}`, model: 'm', kind, status: 500 })),
    );
  });

  it('times out an attempt using the injected clock and falls back', async () => {
    const a = new FakeProvider('a', { kind: 'hang' });
    const b = new FakeProvider('b', { kind: 'ok' });
    const { router, clock, metrics } = setup(
      [a, b],
      [
        ['a', 'ma'],
        ['b', 'mb'],
      ],
    );
    const pending = router.chat('chat', req, ctx());
    await flushMicrotasks();
    clock.advance(999);
    await flushMicrotasks();
    expect(b.calls).toHaveLength(0);
    clock.advance(1);
    await expect(pending).resolves.toMatchObject({ providerId: 'b', attempts: 2 });
    expect(a.calls[0]?.signal.aborted).toBe(true);
    expect(clock.pendingTimers).toBe(0);
    expect(
      await metricValue(metrics, 'gateway_upstream_attempts_total', {
        provider: 'a',
        outcome: 'timeout',
      }),
    ).toBe(1);
  });

  it('passes a client abort through without falling back', async () => {
    const a = new FakeProvider('a', { kind: 'hang' });
    const b = new FakeProvider('b', { kind: 'ok' });
    const { router } = setup(
      [a, b],
      [
        ['a', 'ma'],
        ['b', 'mb'],
      ],
    );
    const controller = new AbortController();
    const pending = router.chat('chat', req, ctx(controller.signal));
    await flushMicrotasks();
    const reason = new Error('client gone');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(b.calls).toHaveLength(0);
  });

  it('propagates non-upstream errors (bugs) unchanged', async () => {
    const { router } = setup([new FakeProvider('a', { kind: 'crash' })], [['a', 'm']]);
    await expect(router.chat('chat', req, ctx())).rejects.toBeInstanceOf(TypeError);
  });

  it('skips targets whose circuit is open and reports them as unavailable', async () => {
    const a = new FakeProvider('a', { kind: 'ok' });
    const b = new FakeProvider('b', { kind: 'ok' });
    const events: string[] = [];
    const breaker: CircuitBreaker = {
      tryAcquire: (t: TargetKey) => t.provider !== 'a',
      onSuccess: (t) => events.push(`success:${t.provider}`),
      onFailure: (t) => events.push(`failure:${t.provider}`),
    };
    const { router, metrics } = setup(
      [a, b],
      [
        ['a', 'ma'],
        ['b', 'mb'],
      ],
      breaker,
    );
    await expect(router.chat('chat', req, ctx())).resolves.toMatchObject({
      providerId: 'b',
      attempts: 1,
    });
    expect(a.calls).toHaveLength(0);
    expect(events).toEqual(['success:b']);
    expect(
      await metricValue(metrics, 'gateway_upstream_attempts_total', {
        provider: 'a',
        outcome: 'circuit_open',
      }),
    ).toBe(1);

    const allOpen = setup([a], [['a', 'ma']], { ...breaker, tryAcquire: () => false });
    const error = await rejection(allOpen.router.chat('chat', req, ctx()));
    expect(error.code).toBe('upstream_unavailable');
    expect(error.headers['x-gateway-attempts']).toBe('0');
  });
});

describe('ModelRouter.chatStream', () => {
  async function drain(stream: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
    const chunks: ChatChunk[] = [];
    for await (const c of stream) chunks.push(c);
    return chunks;
  }

  it('resolves after the first chunk and yields the whole stream', async () => {
    const a = new FakeProvider('a', { kind: 'ok' });
    const { router } = setup([a], [['a', 'ma']]);
    const routed = await router.chatStream('chat', req, ctx());
    expect(routed).toMatchObject({ providerId: 'a', upstreamModel: 'ma', attempts: 1 });
    const chunks = await drain(routed.result);
    expect(chunks.map((c) => c.type)).toEqual(['delta', 'delta', 'done']);
  });

  it('falls back before the first chunk', async () => {
    const a = new FakeProvider('a', { kind: 'fail', error: 'network' });
    const b = new FakeProvider('b', { kind: 'ok' });
    const { router } = setup(
      [a, b],
      [
        ['a', 'ma'],
        ['b', 'mb'],
      ],
    );
    const routed = await router.chatStream('chat', req, ctx());
    expect(routed).toMatchObject({ providerId: 'b', attempts: 2 });
  });

  it('rejects with the mapped error when every target fails before the first chunk', async () => {
    const a = new FakeProvider('a', { kind: 'fail', error: 'timeout' });
    const { router } = setup([a], [['a', 'ma']]);
    expect((await rejection(router.chatStream('chat', req, ctx()))).code).toBe('upstream_timeout');
  });

  it('ends the stream with a GatewayError on a failure after the first chunk', async () => {
    const a = new FakeProvider('a', { kind: 'ok' });
    a.afterFirst = 'fail';
    const b = new FakeProvider('b', { kind: 'ok' });
    const { router } = setup(
      [a, b],
      [
        ['a', 'ma'],
        ['b', 'mb'],
      ],
    );
    const routed = await router.chatStream('chat', req, ctx());
    const seen: ChatChunk[] = [];
    const error = await (async () => {
      for await (const c of routed.result) seen.push(c);
    })().catch((e: unknown) => e);
    expect(seen).toEqual([{ type: 'delta', content: 'first' }]);
    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).code).toBe('upstream_error');
    expect(b.calls).toHaveLength(0);
  });

  it('applies the timeout as an idle timeout between chunks', async () => {
    const a = new FakeProvider('a', { kind: 'ok' });
    a.afterFirst = 'hang';
    const { router, clock } = setup([a], [['a', 'ma']]);
    const routed = await router.chatStream('chat', req, ctx());
    const iterator = routed.result[Symbol.asyncIterator]();
    await iterator.next();
    const next = iterator.next();
    await flushMicrotasks();
    clock.advance(1000);
    const error = await next.catch((e: unknown) => e);
    expect((error as GatewayError).code).toBe('upstream_timeout');
    expect(a.calls[0]?.signal.aborted).toBe(true);
  });

  it('aborts the upstream when the consumer stops early', async () => {
    const a = new FakeProvider('a', { kind: 'ok' });
    const { router, clock } = setup([a], [['a', 'ma']]);
    const routed = await router.chatStream('chat', req, ctx());
    for await (const chunk of routed.result) {
      expect(chunk.type).toBe('delta');
      break;
    }
    expect(a.calls[0]?.signal.aborted).toBe(true);
    expect(clock.pendingTimers).toBe(0);
  });

  it('passes a client abort mid-stream through unchanged', async () => {
    const a = new FakeProvider('a', { kind: 'ok' });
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
});
