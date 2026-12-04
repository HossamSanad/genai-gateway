/**
 * Contract tests: the SDK against the real gateway, listening on loopback.
 */
import { ERROR_CODES as SERVER_ERROR_CODES } from '@genai-gateway/server/src/errors.js';
import { GuardedQuotaStore, StoreErrorReporter } from '@genai-gateway/server/src/limits/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ERROR_CODES,
  GatewayAbortError,
  GatewayApiError,
  GatewayClient,
  GatewayTimeoutError,
  type ChatCompletionChunk,
  type GatewayClientOptions,
  type GatewayErrorCode,
} from '../../src/index.js';
import { ManualClock } from '../helpers/clock.js';
import {
  BuggyProvider,
  DEMO_KEY,
  FRUGAL_KEY,
  LIMITED_KEY,
  LONG_DELTA,
  StallingProvider,
  startGateway,
  type RunningGateway,
  type StartOptions,
} from '../helpers/gateway.js';

let gateway: RunningGateway | undefined;

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

async function setup(
  clientOptions: Partial<GatewayClientOptions> = {},
  startOptions: StartOptions = {},
): Promise<{ client: GatewayClient; gw: RunningGateway }> {
  const gw = await startGateway(startOptions);
  gateway = gw;
  const client = new GatewayClient({
    baseUrl: gw.url,
    apiKey: DEMO_KEY,
    clock: gw.clock,
    random: () => 0,
    ...clientOptions,
  });
  return { client, gw };
}

const hello = [{ role: 'user', content: 'Hello, gateway' }] as const;

async function apiError(promise: Promise<unknown>): Promise<GatewayApiError> {
  const error: unknown = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(GatewayApiError);
  return error as GatewayApiError;
}

describe('chat completions', () => {
  it('returns a typed completion with response metadata', async () => {
    const { client } = await setup();
    const { data, meta } = await client.chat.completions
      .create({ model: 'default', messages: hello })
      .withMeta();

    expect(data.object).toBe('chat.completion');
    expect(data.model).toBe('default');
    expect(data.choices[0]?.message.content).toBe(
      'This is a deterministic mock response from mock-1. You said: Hello, gateway',
    );
    expect(data.choices[0]?.finish_reason).toBe('stop');
    expect(data.usage.total_tokens).toBe(data.usage.prompt_tokens + data.usage.completion_tokens);
    expect(meta).toMatchObject({
      status: 200,
      provider: 'mock',
      upstreamModel: 'mock-1',
      upstreamAttempts: 1,
      attempts: 1,
      rateLimit: { limit: 1000, remaining: 999 },
    });
    expect(data.id).toBe(`chatcmpl-${meta.requestId ?? ''}`);
  });

  it('sends per-request headers, e.g. a correlation id the gateway reuses', async () => {
    const { client } = await setup();
    const { meta } = await client.chat.completions
      .create({ model: 'default', messages: hello }, { headers: { 'x-request-id': 'order-42' } })
      .withMeta();
    expect(meta.requestId).toBe('order-42');
  });

  it('streams typed chunks whose text equals the non-streamed completion', async () => {
    const { client } = await setup();
    const full = await client.chat.completions.create({ model: 'default', messages: hello });
    const stream = await client.chat.completions.create({
      model: 'default',
      messages: hello,
      stream: true,
    });
    const chunks: ChatCompletionChunk[] = [];
    for await (const chunk of stream) chunks.push(chunk);

    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0]?.choices[0]?.delta.role).toBe('assistant');
    const last = chunks.at(-1);
    expect(last?.choices[0]?.finish_reason).toBe('stop');
    expect(last?.usage).toEqual(full.usage);
    const text = chunks.map((c) => c.choices[0]?.delta.content ?? '').join('');
    expect(text).toBe(full.choices[0]?.message.content);
  });

  it('collects a stream into text, finish reason and usage', async () => {
    const { client } = await setup();
    const { data: stream, meta } = await client.chat.completions
      .create({ model: 'default', messages: hello, stream: true, max_tokens: 5 })
      .withMeta();
    const result = await stream.collect();
    expect(meta.provider).toBe('mock');
    expect(result.finishReason).toBe('length');
    expect(result.text).toBe('This is a deterministic mock');
    expect(result.usage.completion_tokens).toBeLessThanOrEqual(5);
  });

  it('fills a prompt template server-side', async () => {
    const { client } = await setup();
    const completion = await client.chat.completions.create({
      model: 'default',
      template: { id: 'summarize', variables: { text: 'CAP and the gateway' } },
    });
    expect(completion.choices[0]?.message.content).toMatch(
      /You said: Summarize: CAP and the gateway$/,
    );
  });

  it('serves a fallback target when the first one fails', async () => {
    const { client } = await setup();
    const { meta } = await client.chat.completions
      .create({ model: 'resilient', messages: hello })
      .withMeta();
    expect(meta).toMatchObject({ provider: 'mock', upstreamAttempts: 2, attempts: 1 });
  });
});

describe('models', () => {
  it('lists the aliases the key may use', async () => {
    const { client } = await setup();
    const models = await client.models.list();
    expect(models.object).toBe('list');
    expect(models.data.map((m) => m.id)).toEqual([
      'default',
      'resilient',
      'broken',
      'down',
      'slow',
      'midstream',
    ]);
  });
});

describe('error codes', () => {
  it.each<[string, () => Promise<unknown>, number, GatewayErrorCode]>([
    ['invalid_api_key', () => clientFor('gk_wrong').models.list(), 401, 'invalid_api_key'],
    [
      'model_not_allowed',
      () => clientFor().chat.completions.create({ model: 'hidden', messages: hello }),
      403,
      'model_not_allowed',
    ],
    [
      'model_not_found',
      () => clientFor().chat.completions.create({ model: 'nope', messages: hello }),
      404,
      'model_not_found',
    ],
    [
      'validation_failed',
      () =>
        clientFor().chat.completions.create({ model: 'default', messages: hello, temperature: 5 }),
      400,
      'validation_failed',
    ],
    [
      'template_error',
      () => clientFor().chat.completions.create({ model: 'default', template: { id: 'missing' } }),
      400,
      'template_error',
    ],
    [
      'content_filtered',
      () =>
        clientFor().chat.completions.create({
          model: 'default',
          messages: [{ role: 'user', content: '-----BEGIN RSA PRIVATE KEY-----' }],
        }),
      400,
      'content_filtered',
    ],
    [
      'payload_too_large',
      () =>
        clientFor().chat.completions.create({
          model: 'default',
          messages: [{ role: 'user', content: 'x'.repeat(5000) }],
        }),
      413,
      'payload_too_large',
    ],
    [
      'not_found',
      () =>
        new GatewayClient({ baseUrl: `${base()}/wrong-prefix`, apiKey: DEMO_KEY }).models.list(),
      404,
      'not_found',
    ],
  ])('maps %s', async (_name, call, status, code) => {
    await setup();
    const error = await apiError(call());
    expect(error).toMatchObject({ status, code, attempts: 1, inStream: false });
    expect(error.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(error.message).toContain(code);
  });

  it('reports upstream_error after retrying it', async () => {
    const { client } = await setup();
    const error = await apiError(
      client.chat.completions.create({ model: 'broken', messages: hello }),
    );
    expect(error).toMatchObject({
      status: 502,
      code: 'upstream_error',
      type: 'upstream_error',
      attempts: 3,
      upstreamAttempts: 1,
    });
  });

  it.each([
    ['down', 503, 'upstream_unavailable'],
    ['slow', 504, 'upstream_timeout'],
  ] as const)('maps the %s alias to %s %s', async (model, status, code) => {
    const { client } = await setup({ maxRetries: 0 });
    const error = await apiError(client.chat.completions.create({ model, messages: hello }));
    expect(error).toMatchObject({ status, code, attempts: 1 });
  });

  it('maps internal_error and does not retry it', async () => {
    const { client } = await setup({}, { provider: new BuggyProvider() });
    const error = await apiError(
      client.chat.completions.create({ model: 'default', messages: hello }),
    );
    expect(error).toMatchObject({ status: 500, code: 'internal_error', attempts: 1 });
  });

  it('maps limits_unavailable from a fail-closed limit store and retries it', async () => {
    const failing = {
      check: () => Promise.reject(new Error('store down')),
      reserve: () => Promise.reject(new Error('store down')),
      settle: () => Promise.resolve(),
    };
    const { client } = await setup(
      {},
      {
        customize: (deps) => ({
          ...deps,
          quotaStore: new GuardedQuotaStore(
            failing,
            'fail-closed',
            new StoreErrorReporter({
              metrics: deps.metrics,
              logger: deps.logger,
              clock: deps.clock,
            }),
            deps.clock,
          ),
        }),
      },
    );
    const pending = apiError(client.chat.completions.create({ model: 'default', messages: hello }));
    // retry-after: 1 on every attempt; advance the shared clock through both retry waits.
    const clock = gateway?.clock;
    for (let retry = 0; retry < 2; retry++) {
      await vi.waitFor(() => {
        expect(clock?.pending).toContain(1000);
      });
      clock?.advance(1000);
    }
    const error = await pending;
    expect(error).toMatchObject({ status: 503, code: 'limits_unavailable', retryAfterMs: 1000 });
    expect(error.attempts).toBe(3);
  });
});

describe('error code table', () => {
  it('lists exactly the codes, statuses and types the gateway can send', () => {
    expect(ERROR_CODES).toEqual(SERVER_ERROR_CODES);
  });

  it('maps shutting_down from a replica whose listener is draining', async () => {
    const { client } = await setup(
      { maxRetries: 0 },
      {
        customize: (deps) => {
          deps.lifecycle.beginShutdown();
          deps.lifecycle.beginDrain();
          return deps;
        },
      },
    );
    const error = await apiError(client.models.list());
    expect(error).toMatchObject({ status: 503, code: 'shutting_down', type: 'api_error' });
  });
});

describe('rate limits and quotas', () => {
  it('waits for retry-after on 429 and then succeeds', async () => {
    const clock = new ManualClock();
    const { client } = await setup({ apiKey: LIMITED_KEY }, { clock });
    await client.chat.completions.create({ model: 'default', messages: hello });
    await client.chat.completions.create({ model: 'default', messages: hello });

    const third = client.chat.completions.create({ model: 'default', messages: hello }).withMeta();
    // Two requests per minute: the next token is 30 s away, and the gateway says so.
    await vi.waitFor(() => {
      expect(clock.pending).toContain(30_000);
    });
    clock.advance(30_000);
    const { meta } = await third;
    expect(meta.attempts).toBe(2);
    expect(meta.rateLimit).toMatchObject({ limit: 2, remaining: 0 });
  });

  it('surfaces rate_limit_exceeded with retryAfterMs when retries are off', async () => {
    const { client } = await setup({ apiKey: LIMITED_KEY, maxRetries: 0 });
    await client.models.list();
    await client.chat.completions.create({ model: 'default', messages: hello });
    await client.chat.completions.create({ model: 'default', messages: hello });
    const error = await apiError(
      client.chat.completions.create({ model: 'default', messages: hello }),
    );
    expect(error).toMatchObject({
      status: 429,
      code: 'rate_limit_exceeded',
      type: 'rate_limit_error',
      retryAfterMs: 30_000,
    });
  });

  it('does not wait until midnight for quota_exceeded', async () => {
    const { client } = await setup({ apiKey: FRUGAL_KEY });
    await client.chat.completions.create({ model: 'default', messages: hello });
    const error = await apiError(
      client.chat.completions.create({ model: 'default', messages: hello }),
    );
    // The manual clock starts at 12:00 UTC.
    expect(error).toMatchObject({
      code: 'quota_exceeded',
      attempts: 1,
      retryAfterMs: 12 * 3600 * 1000,
    });
  });
});

describe('streaming failures and cancellation', () => {
  it('throws a mid-stream error event instead of truncating the stream', async () => {
    const { client } = await setup();
    const stream = await client.chat.completions.create({
      model: 'midstream',
      messages: hello,
      stream: true,
    });
    const received: string[] = [];
    const error = await apiError(
      (async () => {
        for await (const chunk of stream) received.push(chunk.choices[0]?.delta.content ?? '');
      })(),
    );
    // Ten deltas were generated; the output filter's hold-back keeps the last 32 characters back.
    const expected = 'This is a deterministic mock response from mid-1. You said:';
    expect(received.length).toBeGreaterThan(0);
    expect(expected.startsWith(received.join(''))).toBe(true);
    expect(error).toMatchObject({ code: 'upstream_error', status: 502, inStream: true });
    expect(error.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('aborts the upstream call when the consumer leaves the loop', async () => {
    const provider = new StallingProvider();
    const { client } = await setup({}, { provider });
    const stream = await client.chat.completions.create({
      model: 'default',
      messages: hello,
      stream: true,
    });
    for await (const chunk of stream) {
      expect(LONG_DELTA.startsWith(chunk.choices[0]?.delta.content ?? '-')).toBe(true);
      break;
    }
    const reason = await provider.aborted;
    expect((reason as Error).name).toBe('ClientDisconnectedError');
  });

  it('aborts the upstream call on stream.abort() while a read is pending', async () => {
    const provider = new StallingProvider();
    const { client } = await setup({}, { provider });
    const stream = await client.chat.completions.create({
      model: 'default',
      messages: hello,
      stream: true,
    });
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    const pending = iterator.next();
    stream.abort(new Error('user cancelled'));
    await expect(pending).rejects.toBeInstanceOf(GatewayAbortError);
    expect(((await provider.aborted) as Error).name).toBe('ClientDisconnectedError');
  });

  it('aborts the upstream call when the caller signal fires', async () => {
    const provider = new StallingProvider();
    const { client } = await setup({}, { provider });
    const controller = new AbortController();
    const pending = client.chat.completions.create(
      { model: 'default', messages: hello },
      { signal: controller.signal },
    );
    await provider.called;
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(GatewayAbortError);
    expect(((await provider.aborted) as Error).name).toBe('ClientDisconnectedError');
  });

  it('times out on the injected clock and aborts the upstream call', async () => {
    const provider = new StallingProvider();
    const { client, gw } = await setup({ timeoutMs: 1000 }, { provider });
    const pending = client.chat.completions.create({ model: 'default', messages: hello });
    await provider.called;
    gw.clock.advance(1000);
    const error: unknown = await pending.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayTimeoutError);
    expect(error).toMatchObject({ timeoutMs: 1000, attempts: 1 });
    expect(((await provider.aborted) as Error).name).toBe('ClientDisconnectedError');
  });
});

function base(): string {
  if (!gateway) throw new Error('gateway not started');
  return gateway.url;
}

function clientFor(apiKey = DEMO_KEY): GatewayClient {
  return new GatewayClient({ baseUrl: base(), apiKey, maxRetries: 0 });
}
