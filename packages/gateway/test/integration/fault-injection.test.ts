/**
 * Fault injection end to end: real adapters, real `fetch`, fake upstreams on 127.0.0.1 that
 * misbehave in specific ways, and the router (and, where it matters, the whole app) on an
 * injected clock. Each case pins the exact gateway behaviour: error kind, attempts, the target
 * that served the request, and the circuit state.
 */
import type { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderConfig, ResilienceConfig } from '../../src/config/index.js';
import type { ChatChunk, ChatRequest } from '../../src/domain/index.js';
import { GatewayError } from '../../src/errors.js';
import { NoopTracer, PromMetrics } from '../../src/observability/index.js';
import { createProviderRegistry, type CallContext } from '../../src/providers/index.js';
import { ModelRouter, type TargetFailure } from '../../src/routing/index.js';
import {
  FakeUpstream,
  RecordingClock,
  dataEvent,
  hang,
  json,
  sse,
  sseThenDrop,
  until,
  type RecordedRequest,
} from '../helpers/fake-upstream.js';
import {
  createTestGateway,
  metricValue,
  parseSse,
  rawTestConfig,
  testConfig,
  auth,
  type TestGateway,
} from '../helpers/fixtures.js';

const resilience: ResilienceConfig = {
  timeoutMs: 1000,
  maxRetries: 2,
  backoffBaseMs: 100,
  backoffMaxMs: 5000,
  circuit: { failureThreshold: 3, cooldownMs: 10_000 },
};

const upstreams: FakeUpstream[] = [];
let gateway: TestGateway | undefined;

afterEach(async () => {
  await gateway?.app.close();
  gateway = undefined;
  await Promise.all(upstreams.splice(0).map((u) => u.close()));
});

async function upstream(...handlers: Parameters<typeof FakeUpstream.start>): Promise<FakeUpstream> {
  const started = await FakeUpstream.start(...handlers);
  upstreams.push(started);
  return started;
}

const openAiChunk = (content: string, finish: string | null = null) =>
  dataEvent({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] });

/** A well-behaved OpenAI-compatible upstream answering both plain and streamed requests. */
function healthy(text: string) {
  return async (req: RecordedRequest, res: ServerResponse): Promise<void> => {
    if ((req.body as { stream?: boolean }).stream) {
      await sse([openAiChunk(text), openAiChunk('', 'stop'), 'data: [DONE]\n\n'])(req, res);
      return;
    }
    json(200, {
      choices: [{ index: 0, message: { content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    })(req, res);
  };
}

interface Harness {
  router: ModelRouter;
  clock: RecordingClock;
  metrics: PromMetrics;
  circuit(provider: string): Promise<number | undefined>;
  attempts(provider: string, outcome: string): Promise<number | undefined>;
}

/** Router over two targets, `bad` then `good`, built from real provider configs. */
function harness(
  bad: ProviderConfig,
  good: FakeUpstream,
  overrides: Partial<ResilienceConfig> = {},
): Harness {
  const clock = new RecordingClock();
  const metrics = new PromMetrics();
  const providers = createProviderRegistry(
    [bad, { id: 'good', type: 'openai-compatible', baseUrl: good.url }],
    { env: { ANTHROPIC_API_KEY: 'sk-ant' }, clock, random: () => 0, fetch: globalThis.fetch },
  );
  const router = new ModelRouter({
    models: [
      {
        alias: 'chat',
        targets: [
          { provider: 'bad', model: 'bad-model' },
          { provider: 'good', model: 'good-model' },
        ],
      },
    ],
    providers,
    resilience: { ...resilience, ...overrides },
    clock,
    random: () => 0,
    metrics,
    tracer: new NoopTracer(),
  });
  return {
    router,
    clock,
    metrics,
    circuit: (provider) =>
      metricValue(metrics, 'gateway_circuit_state', { provider, model: `${provider}-model` }),
    attempts: (provider, outcome) =>
      metricValue(metrics, 'gateway_upstream_attempts_total', { provider, outcome }),
  };
}

const openAi = (u: FakeUpstream): ProviderConfig => ({
  id: 'bad',
  type: 'openai-compatible',
  baseUrl: u.url,
});
const anthropic = (u: FakeUpstream): ProviderConfig => ({
  id: 'bad',
  type: 'anthropic',
  baseUrl: u.url,
  apiKeyEnv: 'ANTHROPIC_API_KEY',
  defaultMaxTokens: 4096,
});

const req: ChatRequest = { model: 'x', messages: [{ role: 'user', content: 'hello' }] };
const ctx = (): CallContext => ({ signal: new AbortController().signal, requestId: 'r' });

async function gatewayError(promise: Promise<unknown>): Promise<GatewayError> {
  const error = await promise.catch((e: unknown) => e);
  if (!(error instanceof GatewayError)) throw new Error(`expected GatewayError: ${String(error)}`);
  return error;
}

async function drain(stream: AsyncIterable<ChatChunk>, seen: ChatChunk[] = []) {
  for await (const chunk of stream) seen.push(chunk);
  return seen;
}

describe('fault injection through the router', () => {
  it('upstream hangs before headers: times out each attempt, opens the circuit, falls back', async () => {
    const bad = await upstream(hang());
    const good = await upstream(healthy('from good'));
    const h = harness(openAi(bad), good);
    const pending = h.router.chat('chat', req, ctx());
    for (let n = 1; n <= 3; n++) {
      await bad.waitForRequests(n);
      h.clock.advance(1000);
    }
    await expect(pending).resolves.toMatchObject({
      providerId: 'good',
      attempts: 4,
      result: { content: 'from good' },
    });
    // Every timed-out attempt released its connection.
    await Promise.all(bad.requests.map((r) => r.aborted));
    expect(await h.attempts('bad', 'timeout')).toBe(3);
    expect(await h.circuit('bad')).toBe(2);
    expect(h.clock.pendingDelays).toEqual([]);

    // While open, the bad target is skipped without being contacted.
    await expect(h.router.chat('chat', req, ctx())).resolves.toMatchObject({ attempts: 1 });
    expect(bad.requests).toHaveLength(3);
    expect(await h.attempts('bad', 'circuit_open')).toBe(1);

    // After the cooldown a single probe goes out; this time the upstream answers.
    bad.respond(healthy('recovered'));
    h.clock.advance(10_000);
    await expect(h.router.chat('chat', req, ctx())).resolves.toMatchObject({
      providerId: 'bad',
      result: { content: 'recovered' },
    });
    expect(await h.circuit('bad')).toBe(0);
  });

  it('upstream hangs mid-stream: idle timeout ends the stream, no fallback after the first chunk', async () => {
    const bad = await upstream(sse([openAiChunk('partial')], { end: false }));
    const good = await upstream(healthy('from good'));
    const h = harness(openAi(bad), good);
    const routed = await h.router.chatStream('chat', req, ctx());
    expect(routed).toMatchObject({ providerId: 'bad', attempts: 1 });
    const iterator = routed.result[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'delta', content: 'partial' },
    });
    const next = iterator.next();
    await until(() => h.clock.pendingDelays.includes(1000));
    h.clock.advance(1000);
    const error = await gatewayError(next);
    expect(error.code).toBe('upstream_timeout');
    await bad.requests[0]?.aborted;
    expect(good.requests).toHaveLength(0);
    expect(await h.attempts('bad', 'timeout')).toBe(1);
    expect(await h.circuit('bad')).toBe(0);
  });

  it('upstream drops the socket mid-stream: the stream ends with upstream_unavailable', async () => {
    const bad = await upstream(sseThenDrop([openAiChunk('partial')]));
    const good = await upstream(healthy('from good'));
    const h = harness(openAi(bad), good);
    const routed = await h.router.chatStream('chat', req, ctx());
    const seen: ChatChunk[] = [];
    const error = await gatewayError(drain(routed.result, seen));
    expect(seen).toEqual([{ type: 'delta', content: 'partial' }]);
    expect(error.code).toBe('upstream_unavailable');
    expect((error.cause as TargetFailure[])[0]).toMatchObject({ provider: 'bad', kind: 'network' });
    expect(good.requests).toHaveLength(0);
    expect(await h.attempts('bad', 'network')).toBe(1);
  });

  it('upstream drops the socket before the first chunk: retried, then served by the fallback', async () => {
    const bad = await upstream(sseThenDrop([': keep-alive\n\n']));
    const good = await upstream(healthy('from good'));
    const h = harness(openAi(bad), good);
    const routed = await h.router.chatStream('chat', req, ctx());
    expect(routed).toMatchObject({ providerId: 'good', attempts: 4 });
    expect(await drain(routed.result)).toEqual([
      { type: 'delta', content: 'from good' },
      { type: 'done', finishReason: 'stop', usage: expect.any(Object) as unknown },
    ]);
    expect(await h.attempts('bad', 'network')).toBe(3);
    expect(await h.circuit('bad')).toBe(2);
  });

  it.each([
    ['plain', false, json(200, '<html><body>502 Bad Gateway</body></html>')],
    ['streamed', true, sse(['data: {"choices": [{"delta": \n\n'])],
  ])(
    'upstream returns garbage (%s): server failure, retried, then fallback',
    async (_n, stream, handler) => {
      const bad = await upstream(handler);
      const good = await upstream(healthy('from good'));
      const h = harness(openAi(bad), good);
      const routed = stream
        ? await h.router.chatStream('chat', req, ctx())
        : await h.router.chat('chat', req, ctx());
      expect(routed).toMatchObject({ providerId: 'good', attempts: 4 });
      expect(await h.attempts('bad', 'server')).toBe(3);
      expect(await h.circuit('bad')).toBe(2);
    },
  );

  it('upstream returns 429 with retry-after: waits exactly that long, then retries the same target', async () => {
    const bad = await upstream(
      json(429, { error: { type: 'rate_limit' } }, { 'retry-after': '2' }),
    );
    const good = await upstream(healthy('from good'));
    bad.respond(json(429, {}, { 'retry-after': '2' }), healthy('after waiting'));
    const h = harness(openAi(bad), good);
    const pending = h.router.chat('chat', req, ctx());
    await until(() => h.clock.pendingDelays.includes(2000));
    h.clock.advance(1999);
    expect(bad.requests).toHaveLength(1);
    expect(h.clock.pendingDelays).toEqual([2000]);
    h.clock.advance(1);
    await expect(pending).resolves.toMatchObject({
      providerId: 'bad',
      attempts: 2,
      result: { content: 'after waiting' },
    });
    expect(good.requests).toHaveLength(0);
    expect(await h.attempts('bad', 'rate_limited')).toBe(1);
    expect(await h.attempts('bad', 'success')).toBe(1);
    expect(await h.circuit('bad')).toBe(0);
  });

  it('caps a long retry-after at backoffMaxMs', async () => {
    const bad = await upstream(json(503, {}, { 'retry-after': '3600' }), healthy('ok'));
    const good = await upstream(healthy('from good'));
    const h = harness(openAi(bad), good);
    const pending = h.router.chat('chat', req, ctx());
    await until(() => h.clock.pendingDelays.includes(5000));
    h.clock.advance(5000);
    await expect(pending).resolves.toMatchObject({ providerId: 'bad', attempts: 2 });
  });

  it('upstream returns 500 then succeeds: one retry, same target, circuit stays closed', async () => {
    const bad = await upstream(json(500, { error: { message: 'boom' } }), healthy('second time'));
    const good = await upstream(healthy('from good'));
    const h = harness(openAi(bad), good, { circuit: { failureThreshold: 2, cooldownMs: 1 } });
    await expect(h.router.chat('chat', req, ctx())).resolves.toMatchObject({
      providerId: 'bad',
      attempts: 2,
    });
    // The success reset the consecutive-failure count: one more failure does not open it.
    bad.respond(json(500, {}), healthy('again'));
    await h.router.chat('chat', req, ctx());
    expect(await h.circuit('bad')).toBe(0);
    expect(await h.attempts('bad', 'server')).toBe(2);
  });

  it('upstream returns 400: no retry, no fallback, circuit untouched', async () => {
    const bad = await upstream(
      json(400, { error: { type: 'invalid_request_error', message: 'bad temperature' } }),
    );
    const good = await upstream(healthy('from good'));
    const h = harness(openAi(bad), good, { circuit: { failureThreshold: 1, cooldownMs: 1 } });
    const error = await gatewayError(h.router.chat('chat', req, ctx()));
    expect(error.code).toBe('upstream_error');
    expect(error.message).toBe('The upstream provider returned an error.');
    expect(error.headers['x-gateway-attempts']).toBe('1');
    expect(error.cause).toEqual([
      {
        provider: 'bad',
        model: 'bad-model',
        kind: 'client',
        status: 400,
        detail: 'openai-compatible "bad": HTTP 400 (invalid_request_error: bad temperature)',
      },
    ]);
    expect(good.requests).toHaveLength(0);
    expect(await h.circuit('bad')).toBe(0);
  });

  it.each([
    [401, 'auth', 'invalid_api_key'],
    [403, 'auth', 'permission_denied'],
    [404, 'not_found', 'model_not_found'],
  ] as const)(
    'upstream returns %i: no retry, fallback to the next target, counts against the circuit',
    async (status, kind, code) => {
      const bad = await upstream(json(status, { error: { code, message: 'rejected' } }));
      const good = await upstream(healthy('from good'));
      const h = harness(openAi(bad), good, {
        circuit: { failureThreshold: 2, cooldownMs: 10_000 },
      });
      await expect(h.router.chat('chat', req, ctx())).resolves.toMatchObject({
        providerId: 'good',
        attempts: 2,
        result: { content: 'from good' },
      });
      expect(bad.requests).toHaveLength(1);
      expect(await h.attempts('bad', kind)).toBe(1);

      // A misconfigured target fails every request: after the threshold its circuit opens and
      // it stops receiving traffic until the cooldown's probe.
      await h.router.chat('chat', req, ctx());
      expect(await h.circuit('bad')).toBe(2);
      await expect(h.router.chat('chat', req, ctx())).resolves.toMatchObject({ attempts: 1 });
      expect(bad.requests).toHaveLength(2);
    },
  );

  it('anthropic authentication_error falls back without retrying', async () => {
    const bad = await upstream(
      json(401, {
        type: 'error',
        error: { type: 'authentication_error', message: 'invalid x-api-key' },
      }),
    );
    const good = await upstream(healthy('from good'));
    const h = harness(anthropic(bad), good);
    const routed = await h.router.chatStream('chat', req, ctx());
    expect(routed).toMatchObject({ providerId: 'good', attempts: 2 });
    await drain(routed.result);
    expect(bad.requests).toHaveLength(1);
    expect(await h.attempts('bad', 'auth')).toBe(1);
  });

  it('upstream returns 422: no retry, no fallback', async () => {
    const bad = await upstream(json(422, { error: { message: 'unprocessable' } }));
    const good = await upstream(healthy('from good'));
    const h = harness(openAi(bad), good);
    const error = await gatewayError(h.router.chat('chat', req, ctx()));
    expect(error.code).toBe('upstream_error');
    expect(error.headers['x-gateway-attempts']).toBe('1');
    expect(good.requests).toHaveLength(0);
  });

  it('anthropic 529 overloaded is retried', async () => {
    const bad = await upstream(
      json(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
      json(200, {
        content: [{ type: 'text', text: 'hi' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
    const good = await upstream(healthy('from good'));
    const h = harness(anthropic(bad), good);
    await expect(h.router.chat('chat', req, ctx())).resolves.toMatchObject({
      providerId: 'bad',
      attempts: 2,
      result: { content: 'hi' },
    });
    expect(await h.attempts('bad', 'server')).toBe(1);
  });

  it('anthropic overloaded_error event before any text is retried; after text it ends the stream', async () => {
    const start = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`;
    const overloaded = `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })}\n\n`;
    const text = (t: string) =>
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })}\n\n`;
    const stop = `event: message_stop\ndata: {"type":"message_stop"}\n\n`;
    const bad = await upstream(sse([start, overloaded]), sse([start, text('ok'), stop]));
    const good = await upstream(healthy('from good'));
    const h = harness(anthropic(bad), good);
    const routed = await h.router.chatStream('chat', req, ctx());
    expect(routed).toMatchObject({ providerId: 'bad', attempts: 2 });
    expect((await drain(routed.result)).map((c) => c.type)).toEqual(['delta', 'done']);

    bad.respond(sse([start, text('par'), overloaded]));
    const second = await h.router.chatStream('chat', req, ctx());
    const error = await gatewayError(drain(second.result));
    expect(error.code).toBe('upstream_error');
    expect(good.requests).toHaveLength(0);
  });
});

describe('fault injection through the app', () => {
  /** The test gateway with an extra `faulty` alias over `bad` → `good`, routed on `clock`. */
  function startGateway(bad: FakeUpstream, good: FakeUpstream, clock = new RecordingClock()) {
    const raw = rawTestConfig();
    raw.providers = [
      ...(raw.providers as unknown[]),
      { id: 'bad', type: 'openai-compatible', baseUrl: bad.url },
      { id: 'good', type: 'openai-compatible', baseUrl: good.url },
    ];
    raw.models = [
      ...(raw.models as unknown[]),
      {
        alias: 'faulty',
        targets: [
          { provider: 'bad', model: 'bad-model' },
          { provider: 'good', model: 'good-model' },
        ],
      },
    ];
    const tenants = raw.tenants as { allowedModels: string[] }[];
    tenants[0]?.allowedModels.push('faulty');
    raw.resilience = resilience;
    const config = testConfig(raw);
    gateway = createTestGateway(config, (deps) => ({
      ...deps,
      router: new ModelRouter({
        models: config.models,
        providers: createProviderRegistry(config.providers, {
          env: {},
          clock,
          random: () => 0,
          fetch: globalThis.fetch,
        }),
        resilience: config.resilience,
        clock,
        random: () => 0,
        metrics: deps.metrics,
        tracer: deps.tracer,
      }),
    }));
    return { gateway, clock };
  }

  const send = (g: TestGateway, stream = false, content = 'PROMPT-CONTENT-7f3a') =>
    g.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', ...auth() },
      payload: { model: 'faulty', stream, messages: [{ role: 'user', content }] },
    });

  it('400 upstream: 502 upstream_error, upstream body only in the operator log', async () => {
    const bad = await upstream(
      json(400, { error: { type: 'invalid_request_error', message: 'UPSTREAM-SAYS-NO' } }),
    );
    const good = await upstream(healthy('from good'));
    const { gateway: g } = startGateway(bad, good);
    const res = await send(g);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: { code: 'upstream_error' } });
    expect(res.headers['x-gateway-attempts']).toBe('1');
    expect(res.body).not.toContain('UPSTREAM-SAYS-NO');
    const logged = g.logs.find((l) => l.msg === 'upstream request failed');
    expect(JSON.stringify(logged)).toContain('UPSTREAM-SAYS-NO');
    expect(g.rawLogs.join('')).not.toContain('PROMPT-CONTENT-7f3a');
    expect(good.requests).toHaveLength(0);
  });

  it('429 with retry-after then success: 200 from the same target after the wait', async () => {
    const bad = await upstream(json(429, {}, { 'retry-after': '3' }), healthy('patience'));
    const good = await upstream(healthy('from good'));
    const { gateway: g, clock } = startGateway(bad, good);
    const pending = send(g);
    // 3000 ms, distinct from the 1000 ms attempt timer.
    await until(() => clock.pendingDelays.includes(3000));
    clock.advance(3000);
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({ 'x-gateway-provider': 'bad', 'x-gateway-attempts': '2' });
    expect(res.json()).toMatchObject({ choices: [{ message: { content: 'patience' } }] });
  });

  it('garbage upstream: served by the fallback with the attempts reported', async () => {
    const bad = await upstream(json(200, 'not json at all'));
    const good = await upstream(healthy('from good'));
    const { gateway: g } = startGateway(bad, good);
    const res = await send(g);
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({ 'x-gateway-provider': 'good', 'x-gateway-attempts': '4' });
    expect(
      await metricValue(g.metrics, 'gateway_circuit_state', {
        provider: 'bad',
        model: 'bad-model',
      }),
    ).toBe(2);
  });

  it('hang before headers on a stream: falls back and streams from the next target', async () => {
    const bad = await upstream(hang());
    const good = await upstream(healthy('from good'));
    const { gateway: g, clock } = startGateway(bad, good);
    const pending = send(g, true);
    for (let n = 1; n <= 3; n++) {
      await bad.waitForRequests(n);
      clock.advance(1000);
    }
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({ 'x-gateway-provider': 'good', 'x-gateway-attempts': '4' });
    expect(parseSse(res.body).at(-1)).toBe('[DONE]');
  });

  it('socket dropped mid-stream: an SSE error event ends the stream, without [DONE]', async () => {
    const bad = await upstream(sseThenDrop([openAiChunk('partial')]));
    const good = await upstream(healthy('from good'));
    const { gateway: g } = startGateway(bad, good);
    const res = await send(g, true);
    expect(res.statusCode).toBe(200);
    const events = parseSse(res.body);
    expect(events).toHaveLength(2);
    expect(JSON.parse(events[0] ?? '')).toMatchObject({
      choices: [{ delta: { content: 'partial' } }],
    });
    expect(JSON.parse(events[1] ?? '')).toMatchObject({
      error: { code: 'upstream_unavailable' },
    });
    expect(good.requests).toHaveLength(0);
  });
});
