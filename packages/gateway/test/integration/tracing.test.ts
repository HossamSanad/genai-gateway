import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDeps } from '../../src/container.js';
import {
  NoopTracer,
  OtelTracer,
  createLogger,
  createOtlpTracer,
  withTracePropagation,
} from '../../src/observability/index.js';
import {
  DEMO_KEY,
  auth,
  createTestGateway,
  parseSse,
  testConfig,
  type TestGateway,
  rawTestConfig,
} from '../helpers/fixtures.js';
import { FakeUpstream, json } from '../helpers/fake-upstream.js';

const SECRET_PROMPT = 'Hello gateway, my card is 4111 1111 1111 1111';
const buildInfo = { version: '0.0.0-test', revision: 'unknown' };

let gateway: TestGateway | undefined;
let exporter: InMemorySpanExporter;
let tracer: OtelTracer | undefined;
const servers: Server[] = [];
const fakeUpstreams: FakeUpstream[] = [];

afterEach(async () => {
  await Promise.all(fakeUpstreams.splice(0).map((u) => u.close()));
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

function tracedGateway(
  customize?: Parameters<typeof createTestGateway>[1],
  trustIncomingContext = false,
): TestGateway {
  exporter = new InMemorySpanExporter();
  tracer = new OtelTracer({
    serviceName: 'genai-gateway-test',
    buildInfo,
    spanProcessor: new SimpleSpanProcessor({ exporter }),
    trustIncomingContext,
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
    .filter((s) => s.kind === SpanKind.CLIENT)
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

// Needles with a space in them: a bare digit run such as '4111' also occurs in random span ids.
const leakCandidates = [
  'Hello gateway',
  '4111 1111',
  '1111 1111 1111',
  'deterministic mock response',
  DEMO_KEY,
];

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

    expectFlatTree(root);
    // The failing target is retried (maxRetries 2) before the router falls back.
    const all = attempts();
    expect(all.map((s) => s.name)).toEqual([
      'chat bad-1',
      'chat bad-1',
      'chat bad-1',
      'chat mock-1',
    ]);
    expect(all[0]?.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'mock-server-error',
      'gen_ai.request.model': 'bad-1',
      'gateway.attempt': 1,
    });
    expect(all[0]?.attributes['gen_ai.system']).toBeUndefined();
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

  it.each([false, true])(
    'records the tool_calls finish reason and a call count, never tool names, arguments or results (stream: %s)',
    async (stream) => {
      tracedGateway();
      const res = await chat({
        model: 'default',
        stream,
        messages: [
          { role: 'user', content: 'call:secret_tool_name q="SECRET ARGUMENT VALUE"' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: {
                  name: 'secret_tool_name',
                  arguments: '{"q":"SECRET HISTORY ARGUMENT"}',
                },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'SECRET TOOL RESULT' },
          { role: 'user', content: 'call:secret_tool_name q="SECRET ARGUMENT VALUE"' },
        ],
        tools: [
          {
            type: 'function',
            function: { name: 'secret_tool_name', description: 'SECRET TOOL DESCRIPTION' },
          },
        ],
      });
      expect(res.statusCode).toBe(200);
      expect(rootSpan().attributes).toMatchObject({
        'gen_ai.response.finish_reasons': ['tool_calls'],
        'gateway.response.tool_calls': 1,
      });
      expectNoContent([
        ...leakCandidates,
        'secret_tool_name',
        'SECRET TOOL DESCRIPTION',
        'SECRET ARGUMENT VALUE',
        'SECRET HISTORY ARGUMENT',
        'SECRET TOOL RESULT',
      ]);
    },
  );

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

  it('starts a new trace by default, linked to the caller, so a client cannot pick the trace id', async () => {
    tracedGateway();
    const traceId = '0af7651916cd43dd8448eb211c80319c';
    const parentId = 'b7ad6b7169203331';
    const res = await chat(
      { model: 'default', messages: [{ role: 'user', content: 'x' }] },
      { traceparent: `00-${traceId}-${parentId}-00`, tracestate: 'vendor=secret' },
    );
    const root = rootSpan();
    expect(root.spanContext().traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(root.spanContext().traceId).not.toBe(traceId);
    expect(root.parentSpanContext).toBeUndefined();
    expect(res.headers['x-trace-id']).toBe(root.spanContext().traceId);
    expect(root.links).toHaveLength(1);
    expect(root.links[0]?.context).toMatchObject({ traceId, spanId: parentId });
    expect(root.attributes['gateway.incoming_trace_id']).toBe(traceId);
    // The caller's not-sampled flag does not apply to a trace it did not start.
    expect(spans().length).toBeGreaterThan(1);

    exporter.reset();
    await chat({ model: 'default', messages: [{ role: 'user', content: 'x' }] });
    expect(rootSpan().links).toEqual([]);
    expect(rootSpan().attributes['gateway.incoming_trace_id']).toBeUndefined();
  });

  it('continues an incoming W3C trace when trusted, and ignores a malformed traceparent', async () => {
    tracedGateway(undefined, true);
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

  it('propagates traceparent through a real adapter, parented by the attempt span', async () => {
    const upstream = await FakeUpstream.start(
      json(200, {
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      }),
    );
    fakeUpstreams.push(upstream);
    const raw = rawTestConfig();
    raw.providers = [
      ...(raw.providers as unknown[]),
      { id: 'openai', type: 'openai-compatible', baseUrl: `${upstream.url}/v1` },
    ];
    raw.models = (raw.models as { alias: string }[]).map((m) =>
      m.alias === 'default'
        ? { alias: 'default', targets: [{ provider: 'openai', model: 'gpt-test' }] }
        : m,
    );
    // No fetch override: the container wraps the global fetch, as in production.
    exporter = new InMemorySpanExporter();
    tracer = new OtelTracer({
      serviceName: 'genai-gateway-test',
      buildInfo,
      spanProcessor: new SimpleSpanProcessor({ exporter }),
    });
    gateway = createTestGateway(testConfig(raw), undefined, { tracer });

    const res = await chat({ model: 'default', messages: [{ role: 'user', content: 'x' }] });
    expect(res.statusCode).toBe(200);

    const root = rootSpan();
    const [attempt] = attempts();
    expect(attempt?.name).toBe('chat gpt-test');
    expect(attempt?.attributes['gen_ai.provider.name']).toBe('openai');
    expect(attempt?.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]?.headers.traceparent).toBe(
      `00-${root.spanContext().traceId}-${String(attempt?.spanContext().spanId)}-01`,
    );
    expect(upstream.requests[0]?.headers['content-type']).toBe('application/json');
  });

  it("never sends the caller's tracestate or baggage upstream, also when trusting its traceparent", async () => {
    const upstream = await FakeUpstream.start(
      json(200, {
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      }),
    );
    fakeUpstreams.push(upstream);
    const raw = rawTestConfig();
    raw.providers = [
      ...(raw.providers as unknown[]),
      { id: 'openai', type: 'openai-compatible', baseUrl: `${upstream.url}/v1` },
    ];
    raw.models = [{ alias: 'default', targets: [{ provider: 'openai', model: 'gpt-test' }] }];
    raw.tenants = (raw.tenants as { allowedModels: string[] }[]).map((t) => ({
      ...t,
      allowedModels: ['default'],
    }));
    exporter = new InMemorySpanExporter();
    tracer = new OtelTracer({
      serviceName: 'genai-gateway-test',
      buildInfo,
      spanProcessor: new SimpleSpanProcessor({ exporter }),
      trustIncomingContext: true,
    });
    gateway = createTestGateway(testConfig(raw), undefined, { tracer });
    const traceId = '0af7651916cd43dd8448eb211c80319c';
    const res = await chat(
      { model: 'default', messages: [{ role: 'user', content: 'x' }] },
      {
        traceparent: `00-${traceId}-b7ad6b7169203331-01`,
        tracestate: 'vendor=opaque-client-value',
        baggage: 'userId=alice',
      },
    );
    expect(res.statusCode).toBe(200);
    const sent = upstream.requests[0]?.headers;
    expect(sent?.traceparent).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
    expect(sent?.tracestate).toBeUndefined();
    expect(sent?.baggage).toBeUndefined();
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
