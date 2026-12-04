import { afterEach, describe, expect, it } from 'vitest';
import type { ErrorEnvelope } from '../../src/errors.js';
import {
  LIMITED_KEY,
  auth,
  createTestGateway,
  metricValue,
  parseSse,
  rawTestConfig,
  testConfig,
  type TestGateway,
} from '../helpers/fixtures.js';

let gateway: TestGateway;

afterEach(async () => {
  await gateway.app.close();
});

function chat(body: unknown, headers: Record<string, string> = auth()) {
  return gateway.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', ...headers },
    payload: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const hello = { model: 'default', messages: [{ role: 'user', content: 'Hello gateway' }] };

function expectEnvelope(
  res: { statusCode: number; json: () => unknown; headers: Record<string, unknown> },
  status: number,
  code: string,
): ErrorEnvelope['error'] {
  expect(res.statusCode).toBe(status);
  const body = res.json() as ErrorEnvelope;
  expect(Object.keys(body)).toEqual(['error']);
  expect(body.error.code).toBe(code);
  expect(body.error.request_id).toBe(res.headers['x-request-id']);
  expect(typeof body.error.message).toBe('string');
  return body.error;
}

describe('POST /v1/chat/completions (non-streaming)', () => {
  it('returns an OpenAI-shaped completion with gateway headers', async () => {
    gateway = createTestGateway();
    const res = await chat({ ...hello, temperature: 0.2, max_tokens: 100 });

    expect(res.statusCode).toBe(200);
    const requestId = res.headers['x-request-id'];
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.json()).toEqual({
      id: `chatcmpl-${String(requestId)}`,
      object: 'chat.completion',
      created: Math.floor(gateway.clock.now() / 1000),
      model: 'default',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: 'This is a deterministic mock response from mock-1. You said: Hello gateway',
          },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 16, total_tokens: 19 },
    });
    expect(res.headers).toMatchObject({
      'x-gateway-provider': 'mock',
      'x-gateway-upstream-model': 'mock-1',
      'x-gateway-attempts': '1',
      'x-ratelimit-limit': '1000',
      'x-ratelimit-remaining': '999',
      'x-ratelimit-reset': '1',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    });
  });

  it('records metrics, the access log and quota usage', async () => {
    gateway = createTestGateway();
    await chat(hello);
    const labels = { tenant: 'demo', model: 'default', provider: 'mock' };
    expect(
      await metricValue(gateway.metrics, 'gateway_chat_requests_total', {
        ...labels,
        outcome: 'success',
      }),
    ).toBe(1);
    expect(
      await metricValue(gateway.metrics, 'gateway_tokens_total', { ...labels, type: 'completion' }),
    ).toBe(16);
    expect(
      await metricValue(gateway.metrics, 'gateway_http_requests_total', {
        route: '/v1/chat/completions',
        method: 'POST',
        status: '200',
      }),
    ).toBe(1);
    expect((await gateway.deps.quotaStore.check('demo', 100)).used).toBe(19);

    const access = gateway.logs.filter((l) => l.msg === 'request completed');
    expect(access).toHaveLength(1);
    expect(access[0]).toMatchObject({
      tenantId: 'demo',
      model: 'default',
      provider: 'mock',
      status: 200,
      promptTokens: 3,
      completionTokens: 16,
      route: '/v1/chat/completions',
    });
    expect(typeof access[0]?.requestId).toBe('string');
  });

  it('never logs prompt or completion content or credentials', async () => {
    gateway = createTestGateway();
    await chat({ model: 'default', messages: [{ role: 'user', content: 'TOP-SECRET-PROMPT' }] });
    await chat({ model: 'broken', messages: [{ role: 'user', content: 'TOP-SECRET-PROMPT' }] });
    await chat({ ...hello, bogus: 'TOP-SECRET-PROMPT' });
    const all = gateway.rawLogs.join('');
    expect(all).not.toContain('TOP-SECRET-PROMPT');
    expect(all).not.toContain('deterministic mock response');
    expect(all).not.toContain('gk_test_demo_key');
  });

  it('never logs tool names, arguments or results, streamed or not', async () => {
    gateway = createTestGateway();
    // Needles contain spaces, so they cannot collide with random ids or hashes.
    const tools = [
      {
        type: 'function',
        function: {
          name: 'secret_tool_name',
          description: 'SECRET TOOL DESCRIPTION',
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
        },
      },
    ];
    const history = [
      { role: 'user', content: 'call:secret_tool_name q="SECRET ARGUMENT VALUE"' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'secret_tool_name', arguments: '{"q":"SECRET HISTORY ARGUMENT"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'SECRET TOOL RESULT' },
      { role: 'user', content: 'call:secret_tool_name q="SECRET ARGUMENT VALUE"' },
    ];
    for (const stream of [false, true]) {
      const res = await chat({ model: 'default', stream, messages: history, tools });
      expect(res.statusCode).toBe(200);
      // Streamed, the value is split across argument fragments.
      if (!stream) expect(res.body).toContain('SECRET ARGUMENT VALUE');
      await chat({ model: 'broken', stream, messages: history, tools });
      await chat({ model: 'default', stream, messages: history.slice(0, 2), tools });
    }
    const all = gateway.rawLogs.join('');
    for (const needle of [
      'secret_tool_name',
      'SECRET TOOL DESCRIPTION',
      'SECRET ARGUMENT VALUE',
      'SECRET HISTORY ARGUMENT',
      'SECRET TOOL RESULT',
    ]) {
      expect(all).not.toContain(needle);
    }
    const access = gateway.logs.filter((l) => l.msg === 'request completed');
    expect(access.filter((l) => l.status === 200).map((l) => l.toolCalls)).toEqual([1, 1]);
  });

  it('reuses a well-formed inbound x-request-id and replaces a malformed one', async () => {
    gateway = createTestGateway();
    const reused = await chat(hello, { ...auth(), 'x-request-id': 'trace-123' });
    expect(reused.headers['x-request-id']).toBe('trace-123');
    expect(reused.json<{ id: string }>().id).toBe('chatcmpl-trace-123');
    const replaced = await chat(hello, { ...auth(), 'x-request-id': 'bad id with spaces' });
    expect(replaced.headers['x-request-id']).not.toBe('bad id with spaces');
  });

  it('resolves templates into messages', async () => {
    gateway = createTestGateway();
    const res = await chat({
      model: 'default',
      template: { id: 'summarize', variables: { text: 'Cats sleep a lot.' } },
    });
    expect(res.statusCode).toBe(200);
    const content = res.json<{ choices: { message: { content: string } }[] }>().choices[0]?.message
      .content;
    expect(content).toBe(
      'This is a deterministic mock response from mock-1. You said: Summarize: Cats sleep a lot.',
    );
  });

  it('falls back to the next target and reports the attempts', async () => {
    gateway = createTestGateway();
    const res = await chat({ ...hello, model: 'fallback' });
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({
      'x-gateway-provider': 'mock',
      'x-gateway-upstream-model': 'mock-1',
      // 1 + maxRetries (2) attempts on the failing target, then 1 on the fallback.
      'x-gateway-attempts': '4',
    });
  });

  it('settles the quota reservation to actual usage, and to 0 when the upstream fails', async () => {
    gateway = createTestGateway();
    await chat({ ...hello, max_tokens: 50 });
    expect((await gateway.deps.quotaStore.check('demo', 1_000_000)).used).toBe(19);
    await chat({ ...hello, model: 'broken' });
    expect((await gateway.deps.quotaStore.check('demo', 1_000_000)).used).toBe(19);
    await chat({ model: 'default', template: { id: 'nope' } });
    expect((await gateway.deps.quotaStore.check('demo', 1_000_000)).used).toBe(19);
  });

  it('still answers when settling the quota fails', async () => {
    gateway = createTestGateway(undefined, (deps) => ({
      ...deps,
      quotaStore: {
        check: (tenantId, limit) => deps.quotaStore.check(tenantId, limit),
        reserve: (tenantId, limit, tokens) => deps.quotaStore.reserve(tenantId, limit, tokens),
        settle: () => Promise.reject(new Error('store went away')),
      },
    }));
    expect((await chat(hello)).statusCode).toBe(200);
    expect(gateway.logs.find((l) => l.msg === 'quota settlement failed')).toMatchObject({
      level: 'warn',
    });
  });
});

describe('POST /v1/chat/completions (streaming)', () => {
  it('streams chat.completion.chunk events, usage in the final chunk, then [DONE]', async () => {
    gateway = createTestGateway();
    const res = await chat({ ...hello, stream: true });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(res.headers).toMatchObject({
      'x-gateway-provider': 'mock',
      'x-gateway-upstream-model': 'mock-1',
      'x-gateway-attempts': '1',
      'x-ratelimit-limit': '1000',
      'cache-control': 'no-cache',
    });

    const events = parseSse(res.body);
    expect(events.at(-1)).toBe('[DONE]');
    const chunks = events.slice(0, -1).map(
      (e) =>
        JSON.parse(e) as {
          id: string;
          object: string;
          model: string;
          choices: { delta: { role?: string; content?: string }; finish_reason: string | null }[];
          usage?: unknown;
        },
    );
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) {
      expect(chunk.object).toBe('chat.completion.chunk');
      expect(chunk.id).toBe(`chatcmpl-${String(res.headers['x-request-id'])}`);
      expect(chunk.model).toBe('default');
    }
    expect(chunks[0]?.choices[0]?.delta.role).toBe('assistant');
    expect(chunks.slice(1).every((c) => c.choices[0]?.delta.role === undefined)).toBe(true);
    const text = chunks.map((c) => c.choices[0]?.delta.content ?? '').join('');
    expect(text).toBe('This is a deterministic mock response from mock-1. You said: Hello gateway');

    const last = chunks.at(-1);
    expect(last?.choices[0]?.finish_reason).toBe('stop');
    expect(last?.usage).toEqual({ prompt_tokens: 3, completion_tokens: 16, total_tokens: 19 });
    expect(chunks.slice(0, -1).every((c) => c.choices[0]?.finish_reason === null)).toBe(true);
  });

  it('charges the quota and records metrics for streams', async () => {
    gateway = createTestGateway();
    await chat({ ...hello, stream: true });
    expect((await gateway.deps.quotaStore.check('demo', 100)).used).toBe(19);
    const labels = { tenant: 'demo', model: 'default', provider: 'mock' };
    expect(
      await metricValue(gateway.metrics, 'gateway_chat_requests_total', {
        ...labels,
        outcome: 'success',
      }),
    ).toBe(1);
    const exposition = await gateway.metrics.render();
    for (const stage of ['upstream', 'client']) {
      expect(exposition).toContain(
        `gateway_chat_time_to_first_token_seconds_count{model="default",provider="mock",stage="${stage}"} 1`,
      );
    }
    expect(gateway.logs.find((l) => l.msg === 'request completed')).toMatchObject({
      status: 200,
      completionTokens: 16,
    });
  });

  it.each([true, false])(
    'accepts stream_options.include_usage: %s, as OpenAI clients send it, and always reports usage',
    async (includeUsage) => {
      gateway = createTestGateway();
      const res = await chat({
        ...hello,
        stream: true,
        stream_options: { include_usage: includeUsage },
      });
      expect(res.statusCode).toBe(200);
      const events = parseSse(res.body);
      expect(events.at(-1)).toBe('[DONE]');
      const last = JSON.parse(events.at(-2) ?? '') as { usage?: unknown };
      expect(last.usage).toEqual({ prompt_tokens: 3, completion_tokens: 16, total_tokens: 19 });
    },
  );

  it('falls back before the first chunk', async () => {
    gateway = createTestGateway();
    const res = await chat({ ...hello, model: 'fallback', stream: true });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-gateway-attempts']).toBe('4');
    expect(parseSse(res.body).at(-1)).toBe('[DONE]');
  });

  it('returns a JSON error when every target fails before the first chunk', async () => {
    gateway = createTestGateway();
    const res = await chat({ ...hello, model: 'slow', stream: true });
    expectEnvelope(res, 504, 'upstream_timeout');
    expect(res.headers['content-type']).toContain('application/json');
  });

  it('ends the stream with an SSE error event (and no [DONE]) on a mid-stream failure', async () => {
    gateway = createTestGateway();
    const res = await chat({ ...hello, model: 'midstream', stream: true });
    expect(res.statusCode).toBe(200);
    const events = parseSse(res.body);
    expect(events).not.toContain('[DONE]');
    expect(events).toHaveLength(3);
    const error = JSON.parse(events.at(-1) ?? '') as ErrorEnvelope;
    expect(error).toEqual({
      error: {
        type: 'upstream_error',
        code: 'upstream_error',
        message: 'The upstream provider returned an error.',
        request_id: res.headers['x-request-id'],
      },
    });
    expect(
      await metricValue(gateway.metrics, 'gateway_chat_requests_total', {
        model: 'midstream',
        outcome: 'upstream_error',
      }),
    ).toBe(1);
  });
});

describe('error codes', () => {
  it.each([
    ['unknown top-level key', { ...hello, user: 'x' }],
    ['missing model', { messages: hello.messages }],
    ['neither messages nor template', { model: 'default' }],
    ['both messages and template', { ...hello, template: { id: 'summarize', variables: {} } }],
    ['bad role', { model: 'default', messages: [{ role: 'tool', content: 'x' }] }],
    ['temperature out of range', { ...hello, temperature: 3 }],
    ['non-integer max_tokens', { ...hello, max_tokens: 1.5 }],
    ['empty messages', { model: 'default', messages: [] }],
    ['non-object body', [1, 2]],
    ['stream_options without stream', { ...hello, stream_options: { include_usage: true } }],
    [
      'stream_options with stream: false',
      { ...hello, stream: false, stream_options: { include_usage: true } },
    ],
    [
      'unknown stream_options key',
      { ...hello, stream: true, stream_options: { include_usage: true, extra: 1 } },
    ],
  ])('400 validation_failed: %s', async (_name, body) => {
    gateway = createTestGateway();
    expectEnvelope(await chat(body), 400, 'validation_failed');
  });

  it('400 validation_failed names the offending field without echoing values', async () => {
    gateway = createTestGateway();
    const error = expectEnvelope(
      await chat({ model: 'default', messages: [{ role: 'user', content: 42 }], secretKey: 'v' }),
      400,
      'validation_failed',
    );
    expect(error.message).toContain('messages[0].content');
    expect(error.message).toContain('secretKey');
  });

  it('400 validation_failed: malformed JSON, without quoting the body', async () => {
    gateway = createTestGateway();
    const error = expectEnvelope(await chat('{"model": SECRET'), 400, 'validation_failed');
    expect(error.message).toBe('Request body is not valid JSON.');
  });

  it('400 validation_failed: empty body and wrong content type', async () => {
    gateway = createTestGateway();
    expectEnvelope(await chat(''), 400, 'validation_failed');
    const res = await gateway.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { ...auth(), 'content-type': 'text/plain' },
      payload: 'hello',
    });
    expect(expectEnvelope(res, 400, 'validation_failed').message).toBe(
      'Content-Type must be application/json.',
    );
  });

  it('400 template_error: unknown template and missing variable', async () => {
    gateway = createTestGateway();
    const unknown = await chat({ model: 'default', template: { id: 'nope' } });
    expect(expectEnvelope(unknown, 400, 'template_error').message).toBe('Unknown template "nope".');
    const missing = await chat({ model: 'default', template: { id: 'summarize' } });
    expect(expectEnvelope(missing, 400, 'template_error').message).toContain('text');
  });

  it.each([
    ['no header', {}],
    ['unknown key', auth('gk_wrong')],
    ['wrong scheme', { authorization: 'Basic Z2s6eA==' }],
  ])('401 invalid_api_key: %s', async (_name, headers) => {
    gateway = createTestGateway();
    const res = await chat(hello, headers);
    expectEnvelope(res, 401, 'invalid_api_key');
    expect(res.headers['x-request-id']).toBeDefined();
  });

  it('401 comes before body validation', async () => {
    gateway = createTestGateway();
    expectEnvelope(await chat('{not json', {}), 401, 'invalid_api_key');
  });

  it('403 model_not_allowed for an existing alias outside the allow-list', async () => {
    gateway = createTestGateway();
    expectEnvelope(await chat({ ...hello, model: 'hidden' }), 403, 'model_not_allowed');
  });

  it('404 model_not_found for an unknown alias', async () => {
    gateway = createTestGateway();
    expectEnvelope(await chat({ ...hello, model: 'gpt-4o' }), 404, 'model_not_found');
  });

  it('413 payload_too_large over the configured body limit', async () => {
    gateway = createTestGateway();
    const big = { model: 'default', messages: [{ role: 'user', content: 'x'.repeat(4096) }] };
    const error = expectEnvelope(await chat(big), 413, 'payload_too_large');
    expect(error.message).toBe('Request body exceeds the limit of 2048 bytes.');
  });

  it('429 rate_limit_exceeded with retry-after and rate-limit headers', async () => {
    gateway = createTestGateway();
    const key = auth(LIMITED_KEY);
    expect((await chat({ ...hello, max_tokens: 1 }, key)).statusCode).toBe(200);
    expect((await chat({ ...hello, max_tokens: 1 }, key)).statusCode).toBe(200);
    const res = await chat(hello, key);
    expectEnvelope(res, 429, 'rate_limit_exceeded');
    expect(res.headers).toMatchObject({
      'retry-after': '30',
      'x-ratelimit-limit': '2',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': '60',
    });
    expect(
      await metricValue(gateway.metrics, 'gateway_rate_limited_total', {
        tenant: 'limited',
        reason: 'rate_limit',
      }),
    ).toBe(1);

    gateway.clock.advance(30_000);
    expect((await chat({ ...hello, max_tokens: 1 }, key)).statusCode).toBe(200);
  });

  it('429 quota_exceeded once the daily token quota is used, until UTC midnight', async () => {
    gateway = createTestGateway();
    const key = auth(LIMITED_KEY);
    expect((await chat(hello, key)).statusCode).toBe(200);
    gateway.clock.advance(60_000);
    const res = await chat(hello, key);
    expectEnvelope(res, 429, 'quota_exceeded');
    const secondsToMidnight = (Date.UTC(2026, 0, 16) - gateway.clock.now()) / 1000;
    expect(res.headers['retry-after']).toBe(String(secondsToMidnight));
    expect(
      await metricValue(gateway.metrics, 'gateway_rate_limited_total', {
        tenant: 'limited',
        reason: 'quota',
      }),
    ).toBe(1);
  });

  it('502 upstream_error when every target returns a provider error', async () => {
    gateway = createTestGateway();
    const res = await chat({ ...hello, model: 'broken' });
    const error = expectEnvelope(res, 502, 'upstream_error');
    expect(error.message).toBe('The upstream provider returned an error.');
    expect(res.body).not.toContain('injected');
    expect(res.headers['x-gateway-attempts']).toBe('3');
    expect(
      await metricValue(gateway.metrics, 'gateway_chat_requests_total', {
        model: 'broken',
        provider: 'none',
        outcome: 'upstream_error',
      }),
    ).toBe(1);
    expect(gateway.logs.find((l) => l.msg === 'upstream request failed')).toMatchObject({
      level: 'warn',
      upstreamFailures: [
        { provider: 'mock-server-error', model: 'bad-1', kind: 'server', status: 500 },
      ],
    });
  });

  it('502 upstream_error without fallback on an upstream client error', async () => {
    gateway = createTestGateway();
    const res = await chat({ ...hello, model: 'rejected' });
    expectEnvelope(res, 502, 'upstream_error');
    expect(res.headers['x-gateway-attempts']).toBe('1');
  });

  it('503 upstream_unavailable when every target is unreachable', async () => {
    gateway = createTestGateway();
    expectEnvelope(await chat({ ...hello, model: 'down' }), 503, 'upstream_unavailable');
  });

  it('504 upstream_timeout when every target times out', async () => {
    gateway = createTestGateway();
    expectEnvelope(await chat({ ...hello, model: 'slow' }), 504, 'upstream_timeout');
  });

  it('500 internal_error with a generic message; details only in the log', async () => {
    const bug = (): Promise<never> => Promise.reject(new TypeError('adapter bug: detail'));
    gateway = createTestGateway(undefined, (deps) => ({
      ...deps,
      router: { hasAlias: () => true, chat: bug, chatStream: bug },
    }));
    const res = await chat(hello);
    const error = expectEnvelope(res, 500, 'internal_error');
    expect(error.message).toBe('An internal error occurred.');
    expect(res.body).not.toContain('adapter bug');
    const logged = gateway.logs.find((l) => l.msg === 'request failed');
    expect(JSON.stringify(logged)).toContain('adapter bug: detail');
  });

  it('applies the body limit from config', async () => {
    const raw = rawTestConfig();
    raw.server = { bodyLimitBytes: 1_000_000 };
    gateway = createTestGateway(testConfig(raw));
    const big = { model: 'default', messages: [{ role: 'user', content: 'x'.repeat(4096) }] };
    expect((await chat(big)).statusCode).toBe(200);
  });
});
