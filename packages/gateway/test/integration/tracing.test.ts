import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDeps } from '../../src/container.js';
import type { ChatChunk, ChatRequest, ChatResponse } from '../../src/domain/index.js';
import { makeUsage } from '../../src/domain/index.js';
import {
  NoopTracer,
  OtelTracer,
  createLogger,
  createOtlpTracer,
  withTracePropagation,
} from '../../src/observability/index.js';
import { ProviderRegistry, type CallContext, type Provider } from '../../src/providers/index.js';
import { ModelRouter } from '../../src/routing/index.js';
import {
  DEMO_KEY,
  auth,
  createTestGateway,
  parseSse,
  testConfig,
  type TestGateway,
} from '../helpers/fixtures.js';

const SECRET_PROMPT = 'Hello gateway, my card is 4111 1111 1111 1111';
const buildInfo = { version: '0.0.0-test', revision: 'unknown' };

let gateway: TestGateway | undefined;
let exporter: InMemorySpanExporter;
let tracer: OtelTracer | undefined;
const servers: Server[] = [];

afterEach(async () => {
  await gateway?.app.close();
  await tracer?.shutdown();
  gateway = undefined;
  tracer = undefined;
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

function tracedGateway(customize?: Parameters<typeof createTestGateway>[1]): TestGateway {
  exporter = new InMemorySpanExporter();
  tracer = new OtelTracer({
    serviceName: 'genai-gateway-test',
    buildInfo,
    spanProcessor: new SimpleSpanProcessor({ exporter }),
  });
  gateway = createTestGateway(testConfig(), customize, { tracer });
  return gateway;
}

function chat(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  if (!gateway) throw new Error('no gateway');
  return gateway.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', ...auth(), ...headers },
    payload: body,
  });
}

function spans(): ReadableSpan[] {
  return exporter.getFinishedSpans();
}

function rootSpan(): ReadableSpan {
  const roots = spans().filter((s) => s.kind === SpanKind.SERVER);
  expect(roots).toHaveLength(1);
  const [root] = roots;
  if (!root) throw new Error('no root span');
  return root;
}

/** Every span in one trace, every non-root span a direct child of the root. */
function expectFlatTree(root: ReadableSpan): ReadableSpan[] {
  const children = spans().filter((s) => s !== root);
  for (const child of children) {
    expect(child.spanContext().traceId).toBe(root.spanContext().traceId);
    expect(child.parentSpanContext?.spanId, child.name).toBe(root.spanContext().spanId);
  }
  return children;
}

function attempts(): ReadableSpan[] {
  return spans()
    .filter((s) => s.name === 'gen_ai.upstream.attempt')
    .sort(
      (a, b) => Number(a.attributes['gateway.attempt']) - Number(b.attributes['gateway.attempt']),
    );
}

function expectNoContent(content: readonly string[]): void {
  const exported = JSON.stringify(
    spans().map((s) => ({
      name: s.name,
      attributes: s.attributes,
      events: s.events,
      status: s.status,
      links: s.links,
    })),
  );
  for (const text of content) expect(exported).not.toContain(text);
}

const leakCandidates = ['Hello gateway', '4111', 'deterministic mock response', DEMO_KEY];

describe('OpenTelemetry tracing', () => {
  it('records a server span with gen_ai attributes and one child per upstream attempt (fallback)', async () => {
    tracedGateway();
    const res = await chat({
      model: 'fallback',
      messages: [{ role: 'user', content: SECRET_PROMPT }],
    });
    expect(res.statusCode).toBe(200);

    const root = rootSpan();
    expect(root.name).toBe('POST /v1/chat/completions');
    expect(root.status.code).toBe(SpanStatusCode.UNSET);
    expect(root.attributes).toMatchObject({
      'http.request.method': 'POST',
      'http.route': '/v1/chat/completions',
      'http.response.status_code': 200,
      'tenant.id': 'demo',
      'gen_ai.operation.name': 'chat',
      'gen_ai.request.model': 'fallback',
      'gen_ai.response.model': 'mock-1',
      'gen_ai.provider.name': 'mock',
      'gen_ai.usage.input_tokens': expect.any(Number) as number,
      'gen_ai.usage.output_tokens': expect.any(Number) as number,
      'gen_ai.response.finish_reasons': ['stop'],
    });
    expect(root.resource.attributes).toMatchObject({
      'service.name': 'genai-gateway-test',
      'service.version': '0.0.0-test',
    });

    const children = expectFlatTree(root);
    expect(children.map((s) => s.name)).toEqual(
      expect.arrayContaining(['gen_ai.upstream.attempt']),
    );
    // The failing target is retried (maxRetries 2) before the router falls back.
    const all = attempts();
    expect(all).toHaveLength(4);
    const succeeded = all.at(-1);
    for (const failed of all.slice(0, -1)) {
      expect(failed.status).toEqual({ code: SpanStatusCode.ERROR, message: 'server' });
      expect(failed.attributes['error.type']).toBe('server');
    }
    expect(succeeded?.status.code).toBe(SpanStatusCode.UNSET);

    expect(res.headers['x-trace-id']).toBe(root.spanContext().traceId);
    const access = gateway?.logs.find((l) => l.msg === 'request completed');
    expect(access?.traceId).toBe(root.spanContext().traceId);
    expectNoContent(leakCandidates);
  });

  it('traces a streaming request the same way and ends the root span when the stream ends', async () => {
    tracedGateway();
    const res = await chat({
      model: 'fallback',
      stream: true,
      messages: [{ role: 'user', content: SECRET_PROMPT }],
    });
    expect(parseSse(res.body).at(-1)).toBe('[DONE]');

    const root = rootSpan();
    expect(root.ended).toBe(true);
    expect(root.attributes).toMatchObject({
      'gen_ai.request.model': 'fallback',
      'gen_ai.response.model': 'mock-1',
      'gen_ai.provider.name': 'mock',
      'gen_ai.response.finish_reasons': ['stop'],
      'http.response.status_code': 200,
    });
    expect(root.attributes['gen_ai.usage.output_tokens']).toBeGreaterThan(0);
    expectFlatTree(root);
    expect(attempts().map((s) => s.status.code)).toEqual([
      SpanStatusCode.ERROR,
      SpanStatusCode.ERROR,
      SpanStatusCode.ERROR,
      SpanStatusCode.UNSET,
    ]);
    expectNoContent(leakCandidates);
  });

  it('fails the root span on 5xx with the error code only, and marks a mid-stream failure', async () => {
    tracedGateway();
    expect(
      (await chat({ model: 'broken', messages: [{ role: 'user', content: 'x' }] })).statusCode,
    ).toBe(502);
    let root = rootSpan();
    expect(root.status).toEqual({ code: SpanStatusCode.ERROR, message: 'upstream_error' });
    expect(root.attributes['error.type']).toBe('upstream_error');
    expect(root.events).toEqual([]);

    exporter.reset();
    const stream = await chat({
      model: 'midstream',
      stream: true,
      messages: [{ role: 'user', content: 'x' }],
    });
    expect(stream.statusCode).toBe(200);
    root = rootSpan();
    expect(root.status).toEqual({ code: SpanStatusCode.ERROR, message: 'upstream_error' });
    expectNoContent(['injected']);
  });

  it('records 4xx outcomes as error.type without failing the span', async () => {
    tracedGateway();
    const res = await chat({ model: 'gpt-unknown', messages: [{ role: 'user', content: 'x' }] });
    expect(res.statusCode).toBe(404);
    const root = rootSpan();
    expect(root.status.code).toBe(SpanStatusCode.UNSET);
    expect(root.attributes['error.type']).toBe('model_not_found');
    expect(root.attributes['gen_ai.request.model']).toBeUndefined();
  });

  it('continues an incoming W3C trace and ignores a malformed traceparent', async () => {
    tracedGateway();
    const traceId = '0af7651916cd43dd8448eb211c80319c';
    const parentId = 'b7ad6b7169203331';
    const res = await chat(
      { model: 'default', messages: [{ role: 'user', content: 'x' }] },
      { traceparent: `00-${traceId}-${parentId}-01` },
    );
    let root = rootSpan();
    expect(root.spanContext().traceId).toBe(traceId);
    expect(root.parentSpanContext?.spanId).toBe(parentId);
    expect(res.headers['x-trace-id']).toBe(traceId);

    // A caller cannot opt its requests out of tracing with the not-sampled flag.
    exporter.reset();
    await chat(
      { model: 'default', messages: [{ role: 'user', content: 'x' }] },
      { traceparent: `00-${traceId}-${parentId}-00` },
    );
    expect(rootSpan().spanContext().traceId).toBe(traceId);
    expect(spans().length).toBeGreaterThan(1);

    exporter.reset();
    await chat(
      { model: 'default', messages: [{ role: 'user', content: 'x' }] },
      { traceparent: 'not-a-traceparent' },
    );
    root = rootSpan();
    expect(root.spanContext().traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(root.spanContext().traceId).not.toBe(traceId);
    expect(root.parentSpanContext).toBeUndefined();
  });

  it('does not trace probes and scrapes, and names unmatched routes by method only', async () => {
    const { app } = tracedGateway();
    await app.inject({ url: '/healthz' });
    await app.inject({ url: '/metrics' });
    expect(spans()).toEqual([]);
    const res = await app.inject({ url: '/v1/does-not-exist/12345' });
    expect(res.statusCode).toBe(404);
    const root = rootSpan();
    expect(root.name).toBe('GET');
    expect(root.attributes['http.route']).toBeUndefined();
    expect(JSON.stringify(root.attributes)).not.toContain('12345');
  });

  it('injects traceparent into upstream requests, parented by the attempt span', async () => {
    const received: IncomingHttpHeaders[] = [];
    const upstream = createServer((req, res) => {
      received.push(req.headers);
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
    servers.push(upstream);
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/chat`;

    /** A provider that calls its upstream with the injected fetch, as real adapters do. */
    class FetchingProvider implements Provider {
      readonly id = 'mock';
      constructor(private readonly fetch: typeof globalThis.fetch) {}
      async chat(_req: ChatRequest, ctx: CallContext): Promise<ChatResponse> {
        await this.fetch(url, {
          method: 'POST',
          headers: { 'x-custom': 'kept' },
          signal: ctx.signal,
        });
        return { content: 'ok', finishReason: 'stop', usage: makeUsage(1, 1) };
      }
      chatStream(): AsyncIterable<ChatChunk> {
        throw new Error('streaming is not exercised here');
      }
    }

    tracedGateway((deps) => ({
      ...deps,
      router: new ModelRouter({
        models: deps.config.models,
        providers: new ProviderRegistry([
          new FetchingProvider(withTracePropagation(globalThis.fetch, deps.tracer)),
        ]),
        resilience: deps.config.resilience,
        clock: deps.clock,
        random: () => 0,
        metrics: deps.metrics,
        tracer: deps.tracer,
      }),
    }));
    expect(
      (await chat({ model: 'default', messages: [{ role: 'user', content: 'x' }] })).statusCode,
    ).toBe(200);

    const [attempt] = attempts();
    const root = rootSpan();
    expect(received).toHaveLength(1);
    expect(received[0]?.traceparent).toBe(
      `00-${root.spanContext().traceId}-${String(attempt?.spanContext().spanId)}-01`,
    );
    expect(received[0]?.['x-custom']).toBe('kept');
  });
});

describe('withTracePropagation', () => {
  it('passes requests through untouched when tracing is off', async () => {
    const calls: unknown[][] = [];
    const fetchSpy = ((...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve(new Response('ok'));
    }) as typeof globalThis.fetch;
    const init = { headers: { a: 'b' } };
    await withTracePropagation(fetchSpy, new NoopTracer())('http://example.test', init);
    expect(calls[0]?.[1]).toBe(init);
  });

  it('supports client-kind child spans for calls to other services', async () => {
    const memory = new InMemorySpanExporter();
    const otel = new OtelTracer({
      serviceName: 't',
      buildInfo,
      spanProcessor: new SimpleSpanProcessor({ exporter: memory }),
    });
    tracer = otel;
    await otel.inSpan('chat mock-1', {}, () => Promise.resolve(), { kind: 'client' });
    await expect(
      otel.inSpan('failing', {}, () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    const [client, failing] = memory.getFinishedSpans();
    expect(client?.kind).toBe(SpanKind.CLIENT);
    expect(failing?.status).toEqual({ code: SpanStatusCode.ERROR, message: 'Error' });
    expect(JSON.stringify(failing?.attributes)).not.toContain('boom');
  });

  it('keeps the headers of a Request input when adding trace context', async () => {
    const otel = new OtelTracer({
      serviceName: 't',
      buildInfo,
      spanProcessor: new SimpleSpanProcessor({ exporter: new InMemorySpanExporter() }),
    });
    tracer = otel;
    let seen: Headers | undefined;
    const fetchSpy = ((_input: unknown, init?: RequestInit) => {
      seen = new Headers(init?.headers);
      return Promise.resolve(new Response('ok'));
    }) as typeof globalThis.fetch;
    await otel.inSpan('outer', {}, () =>
      withTracePropagation(
        fetchSpy,
        otel,
      )(new Request('http://example.test', { headers: { authorization: 'Bearer upstream' } })),
    );
    expect(seen?.get('authorization')).toBe('Bearer upstream');
    expect(seen?.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  });
});

describe('OTLP export', () => {
  it('is selected by OTEL_EXPORTER_OTLP_ENDPOINT and flushes buffered spans on close', async () => {
    const bodies: { path: string | undefined; body: string }[] = [];
    const collector = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        bodies.push({ path: req.url, body });
        res.setHeader('content-type', 'application/json');
        res.end('{}');
      });
    });
    servers.push(collector);
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(collector.address() as AddressInfo).port}/`;

    const deps = buildDeps(testConfig(), {
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_SERVICE_NAME: 'gw-under-test' },
      logger: createLogger({ level: 'silent' }),
    });
    expect(deps.tracer).toBeInstanceOf(OtelTracer);
    deps.tracer.startSpan('flushed-on-close').end();
    // The batch processor holds the span (5 s schedule); close must export it.
    expect(bodies).toEqual([]);
    await deps.close();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.path).toBe('/v1/traces');
    expect(bodies[0]?.body).toContain('flushed-on-close');
    expect(bodies[0]?.body).toContain('gw-under-test');
  });

  it('honours a signal-specific traces endpoint as-is', () => {
    const otlp = createOtlpTracer(
      { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://127.0.0.1:1/custom' },
      buildInfo,
    );
    tracer = otlp;
    expect(otlp).toBeInstanceOf(OtelTracer);
  });

  it('stays off without an endpoint', () => {
    const deps = buildDeps(testConfig(), { env: {}, logger: createLogger({ level: 'silent' }) });
    expect(deps.tracer).toBeInstanceOf(NoopTracer);
  });
});
