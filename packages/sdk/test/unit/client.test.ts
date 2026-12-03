import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  APIPromise,
  GatewayAbortError,
  GatewayApiError,
  GatewayClient,
  GatewayConnectionError,
  GatewayProtocolError,
  GatewayTimeoutError,
  type GatewayClientOptions,
} from '../../src/index.js';
import { ManualClock } from '../helpers/clock.js';
import {
  COMPLETION,
  connectionRefused,
  envelope,
  fakeFetch,
  flush,
  hang,
  json,
  type FakeFetch,
  type Handler,
} from '../helpers/fake-fetch.js';

const KEY = 'gk_unit_secret_key';
const messages = [{ role: 'user', content: 'hi' }] as const;

function setup(handlers: Handler[], options: Partial<GatewayClientOptions> = {}) {
  const fake: FakeFetch = fakeFetch(...handlers);
  const clock = new ManualClock();
  const client = new GatewayClient({
    baseUrl: 'http://gateway.test',
    apiKey: KEY,
    fetch: fake.fetch,
    clock,
    random: () => 0.5,
    ...options,
  });
  return { client, clock, fake, requests: fake.requests };
}

function create(client: GatewayClient) {
  return client.chat.completions.create({ model: 'default', messages });
}

async function rejection(promise: PromiseLike<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

/** Waits until the clock has a pending timer of `ms`, then fires it. */
async function elapse(clock: ManualClock, ms: number): Promise<void> {
  await vi.waitFor(() => {
    expect(clock.pending).toContain(ms);
  });
  clock.advance(ms);
}

describe('requests', () => {
  it('sends the body, the key and JSON headers to /v1/chat/completions', async () => {
    const { client, requests } = setup([() => json(COMPLETION)], {
      headers: { 'x-team': 'a', authorization: 'Bearer spoofed' },
    });
    const result = await client.chat.completions.create(
      { model: 'default', messages, temperature: 0.2 },
      { headers: { 'x-request-id': 'r-1', 'x-team': 'b' } },
    );
    expect(result).toEqual(COMPLETION);
    const [request] = requests;
    expect(request?.url).toBe('http://gateway.test/v1/chat/completions');
    expect(request?.init.method).toBe('POST');
    expect(request?.init.redirect).toBe('manual');
    expect(request?.body).toEqual({ model: 'default', messages, temperature: 0.2 });
    expect(Object.fromEntries(request?.headers ?? [])).toEqual({
      accept: 'application/json',
      authorization: `Bearer ${KEY}`,
      'content-type': 'application/json',
      'x-request-id': 'r-1',
      'x-team': 'b',
    });
  });

  it('keeps a path prefix of the base URL and drops trailing slashes', async () => {
    const { client, requests } = setup([() => json({ object: 'list', data: [] })], {
      baseUrl: 'https://example.test/gateway/',
    });
    await client.models.list();
    expect(requests[0]?.url).toBe('https://example.test/gateway/v1/models');
    expect(requests[0]?.init.method).toBe('GET');
    expect(requests[0]?.headers.has('content-type')).toBe(false);
  });

  it('exposes metadata through withMeta()', async () => {
    const headers = {
      'x-request-id': 'req-9',
      'x-trace-id': 'trace-9',
      'x-gateway-provider': 'openai',
      'x-gateway-upstream-model': 'gpt-x',
      'x-gateway-attempts': '2',
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': '59',
      'x-ratelimit-reset': '1',
    };
    const { client } = setup([() => json(COMPLETION, 200, headers)]);
    const { data, meta } = await create(client).withMeta();
    expect(data).toEqual(COMPLETION);
    expect(meta).toMatchObject({
      status: 200,
      requestId: 'req-9',
      traceId: 'trace-9',
      provider: 'openai',
      upstreamModel: 'gpt-x',
      upstreamAttempts: 2,
      attempts: 1,
      rateLimit: { limit: 60, remaining: 59, resetSeconds: 1 },
    });
  });

  it('reports no rate limit when the headers are absent or malformed', async () => {
    const { client } = setup([() => json(COMPLETION, 200, { 'x-ratelimit-limit': 'many' })]);
    const { meta } = await create(client).withMeta();
    expect(meta.rateLimit).toBeUndefined();
    expect(meta.provider).toBeUndefined();
  });

  it('rejects a success body of the wrong shape without retrying', async () => {
    const { client, requests } = setup([() => json({ hello: 'world' })]);
    expect(await rejection(create(client))).toBeInstanceOf(GatewayProtocolError);
    const notJson = setup([() => new Response('<html>', { status: 200 })]);
    expect(await rejection(create(notJson.client))).toBeInstanceOf(GatewayProtocolError);
    expect(requests).toHaveLength(1);
  });
});

describe('APIPromise', () => {
  it('behaves like a promise', async () => {
    const { client } = setup([() => json(COMPLETION)]);
    const promise = create(client);
    expect(promise).toBeInstanceOf(APIPromise);
    expect(Object.prototype.toString.call(promise)).toBe('[object APIPromise]');
    const onFinally = vi.fn();
    expect(await promise.finally(onFinally)).toEqual(COMPLETION);
    expect(onFinally).toHaveBeenCalledOnce();
    expect(await promise.then((c) => c.id)).toBe(COMPLETION.id);
  });

  it('rejects through catch()', async () => {
    const { client } = setup([() => envelope('invalid_api_key', 401)]);
    const error = await create(client).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayApiError);
  });
});

describe('errors', () => {
  it('maps the error envelope', async () => {
    const { client, requests } = setup([
      () => envelope('model_not_allowed', 403, { 'x-trace-id': 't-1' }, 'Not for you.'),
    ]);
    const error = (await rejection(create(client))) as GatewayApiError;
    expect(error).toBeInstanceOf(GatewayApiError);
    expect(error).toMatchObject({
      name: 'GatewayApiError',
      status: 403,
      code: 'model_not_allowed',
      type: 'permission_error',
      requestId: 'req-1',
      traceId: 't-1',
      retryAfterMs: undefined,
      attempts: 1,
      inStream: false,
      message: 'HTTP 403: model_not_allowed: Not for you.',
    });
    expect(requests).toHaveLength(1);
  });

  it('keeps the status of a response without envelope and of an unknown code', async () => {
    const html = setup([() => new Response('<h1>Bad gateway</h1>', { status: 502 })], {
      maxRetries: 0,
    });
    const error = (await rejection(create(html.client))) as GatewayApiError;
    expect(error).toMatchObject({ status: 502, code: undefined, type: undefined });
    expect(error.message).toBe('HTTP 502: the response carried no gateway error envelope');

    const future = setup([() => envelope('brand_new_code', 400)]);
    const unknown = (await rejection(create(future.client))) as GatewayApiError;
    expect(unknown).toMatchObject({ status: 400, code: undefined, requestId: 'req-1' });
    expect(unknown.message).toContain('unknown_error');
  });

  it('does not follow redirects', async () => {
    const { client } = setup([
      () => new Response(null, { status: 307, headers: { location: 'http://elsewhere.test/' } }),
    ]);
    expect(await rejection(create(client))).toMatchObject({ status: 307 });
  });

  it('never puts the API key into messages, even when the server echoes it', async () => {
    const { client } = setup([() => envelope('invalid_api_key', 401, {}, `Unknown key ${KEY}`)]);
    const error = (await rejection(create(client))) as GatewayApiError;
    expect(error.message).toBe('HTTP 401: invalid_api_key: Unknown key [REDACTED]');

    const leaky = setup(
      [() => Promise.reject(new TypeError(`could not send header Bearer ${KEY}`))],
      { maxRetries: 0 },
    );
    const connection = (await rejection(create(leaky.client))) as Error;
    expect(connection).toBeInstanceOf(GatewayConnectionError);
    expect(connection.message).not.toContain(KEY);
    expect(connection.message).toContain('[REDACTED]');

    expect(inspect(leaky.client, { depth: 10, showHidden: true })).not.toContain(KEY);
    expect(JSON.stringify(leaky.client)).not.toContain(KEY);
  });
});

describe('retries', () => {
  it('retries 502, 503 and 504 with exponential backoff and full jitter', async () => {
    const { client, clock, requests } = setup([
      () => envelope('upstream_error', 502),
      () => envelope('upstream_unavailable', 503),
      () => json(COMPLETION),
    ]);
    const pending = create(client).withMeta();
    // random() = 0.5: retry 0 waits 0.5 * 500, retry 1 waits 0.5 * 1000.
    await elapse(clock, 250);
    await elapse(clock, 500);
    const { meta } = await pending;
    expect(meta.attempts).toBe(3);
    expect(requests).toHaveLength(3);
  });

  it('honours retry-after on 429', async () => {
    const { client, clock, requests } = setup([
      () => envelope('rate_limit_exceeded', 429, { 'retry-after': '3' }),
      () => json(COMPLETION),
    ]);
    const pending = create(client);
    await elapse(clock, 3000);
    await pending;
    expect(requests).toHaveLength(2);
  });

  it('gives up after maxRetries and reports every attempt', async () => {
    const { client, clock, requests } = setup([() => envelope('upstream_timeout', 504)], {
      maxRetries: 1,
    });
    const pending = rejection(create(client));
    await elapse(clock, 250);
    const error = (await pending) as GatewayApiError;
    expect(error).toMatchObject({ code: 'upstream_timeout', attempts: 2 });
    expect(requests).toHaveLength(2);
  });

  it('does not wait for a retry-after beyond maxRetryAfterMs', async () => {
    const { client, requests } = setup([
      () => envelope('quota_exceeded', 429, { 'retry-after': '3600' }),
    ]);
    const error = (await rejection(create(client))) as GatewayApiError;
    expect(error).toMatchObject({ code: 'quota_exceeded', retryAfterMs: 3_600_000, attempts: 1 });
    expect(requests).toHaveLength(1);
  });

  it.each([
    ['validation_failed', 400],
    ['invalid_api_key', 401],
    ['content_filtered', 400],
    ['internal_error', 500],
  ])('does not retry %s', async (code, status) => {
    const { client, requests } = setup([() => envelope(code, status)]);
    expect(await rejection(create(client))).toMatchObject({ code, status });
    expect(requests).toHaveLength(1);
  });

  it('retries a refused connection and then reports a connection error', async () => {
    const { client, clock, requests } = setup([connectionRefused], { maxRetries: 1 });
    const pending = rejection(create(client));
    await elapse(clock, 250);
    const error = (await pending) as GatewayConnectionError;
    expect(error).toBeInstanceOf(GatewayConnectionError);
    expect(error.message).toBe(
      'Could not reach the gateway at http://gateway.test (ECONNREFUSED).',
    );
    expect(error.attempts).toBe(2);
    expect(requests).toHaveLength(2);
  });

  it('describes a failure without a cause code by its message', async () => {
    const { client } = setup([() => Promise.reject(new TypeError('fetch failed'))], {
      maxRetries: 0,
    });
    const error = (await rejection(create(client))) as Error;
    expect(error.message).toContain('(fetch failed)');
    const odd = setup([() => Promise.reject(new Error('x', { cause: 'odd' }))], { maxRetries: 0 });
    expect(((await rejection(create(odd.client))) as Error).message).toContain('(x)');
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a non-Error rejection is the case under test
    const thrown = setup([() => Promise.reject('string')], { maxRetries: 0 });
    expect(((await rejection(create(thrown.client))) as Error).message).toContain(
      '(network error)',
    );
  });

  it('does not retry a body cut off after a success status: the gateway may have charged', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":'));
        controller.error(new TypeError('terminated'));
      },
    });
    const { client, requests } = setup([() => new Response(body, { status: 200 })]);
    const error = (await rejection(create(client))) as GatewayConnectionError;
    expect(error).toBeInstanceOf(GatewayConnectionError);
    expect(error.message).toBe('The connection was lost while reading the response.');
    expect(requests).toHaveLength(1);
  });

  it('stops waiting and does not retry when the caller aborts during backoff', async () => {
    const controller = new AbortController();
    const { client, clock, requests } = setup([() => envelope('upstream_error', 502)]);
    const pending = rejection(
      client.chat.completions.create({ model: 'default', messages }, { signal: controller.signal }),
    );
    await vi.waitFor(() => {
      expect(clock.pending).toContain(250);
    });
    controller.abort('changed my mind');
    const error = (await pending) as GatewayAbortError;
    expect(error).toBeInstanceOf(GatewayAbortError);
    expect(error.cause).toBe('changed my mind');
    expect(requests).toHaveLength(1);
    expect(clock.pending).toEqual([]);
  });

  it('retries immediately when the jittered delay is zero', async () => {
    const { client, requests } = setup(
      [() => envelope('upstream_error', 502), () => json(COMPLETION)],
      { random: () => 0 },
    );
    await create(client);
    expect(requests).toHaveLength(2);
  });

  it('honours per-request maxRetries', async () => {
    const { client, requests } = setup([() => envelope('upstream_error', 502)]);
    await rejection(
      client.chat.completions.create({ model: 'default', messages }, { maxRetries: 0 }),
    );
    expect(requests).toHaveLength(1);
  });
});

describe('timeouts and aborts', () => {
  it('times out waiting for headers, aborts the fetch and does not retry', async () => {
    const { client, clock, requests } = setup([hang], { timeoutMs: 5000 });
    const pending = rejection(create(client));
    await elapse(clock, 5000);
    const error = (await pending) as GatewayTimeoutError;
    expect(error).toBeInstanceOf(GatewayTimeoutError);
    expect(error).toMatchObject({ timeoutMs: 5000, attempts: 1 });
    expect(error.message).toBe('The request timed out after 5000 ms.');
    expect(requests[0]?.signal.aborted).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it('times out while reading a slow body', async () => {
    const body = new ReadableStream<Uint8Array>({ start: () => undefined });
    const { client, clock } = setup([() => new Response(body, { status: 200 })], {
      timeoutMs: 100,
    });
    const pending = rejection(
      client.chat.completions.create({ model: 'd', messages }, { timeoutMs: 50 }),
    );
    await flush(); // the headers have arrived; the body never does
    await elapse(clock, 50);
    expect(await pending).toBeInstanceOf(GatewayTimeoutError);
  });

  it('still reports the status when an error body times out', async () => {
    const body = new ReadableStream<Uint8Array>({ start: () => undefined });
    const { client, clock } = setup([() => new Response(body, { status: 401 })], {
      timeoutMs: 100,
    });
    const pending = rejection(create(client));
    await flush(); // the headers have arrived; the body never does
    await elapse(clock, 100);
    expect(await pending).toMatchObject({ status: 401, code: undefined });
  });

  it('aborts when the caller signal fires while the error body is read', async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({ start: () => undefined });
    const { client } = setup([() => new Response(body, { status: 503 })]);
    const pending = rejection(
      client.chat.completions.create({ model: 'd', messages }, { signal: controller.signal }),
    );
    await flush();
    controller.abort();
    expect(await pending).toBeInstanceOf(GatewayAbortError);
  });

  it('aborts in flight and when the signal is already aborted', async () => {
    const controller = new AbortController();
    const { client, requests } = setup([hang]);
    const pending = rejection(
      client.chat.completions.create({ model: 'd', messages }, { signal: controller.signal }),
    );
    await vi.waitFor(() => {
      expect(requests).toHaveLength(1);
    });
    controller.abort(new Error('stop'));
    expect(await pending).toBeInstanceOf(GatewayAbortError);
    expect(requests[0]?.signal.aborted).toBe(true);

    const early = await rejection(
      client.chat.completions.create({ model: 'd', messages }, { signal: controller.signal }),
    );
    expect(early).toBeInstanceOf(GatewayAbortError);
  });

  it('detaches from a long-lived caller signal once a request completes', async () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const { client } = setup([() => json(COMPLETION)]);
    await client.chat.completions.create({ model: 'd', messages }, { signal: controller.signal });
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('treats an infinite timeout as none', async () => {
    const { client, clock } = setup([() => json(COMPLETION)], { timeoutMs: Infinity });
    await create(client);
    expect(clock.pending).toEqual([]);
  });
});

describe('construction', () => {
  it.each([
    [{ apiKey: '' }, 'apiKey must be'],
    [{ apiKey: 'has space' }, 'apiKey must be'],
    [{ baseUrl: 'http://user:pass@gateway.test' }, 'must not contain credentials'],
    [{ timeoutMs: 0 }, 'timeoutMs is out of range'],
    [{ maxRetries: -1 }, 'maxRetries is out of range'],
    [{ maxRetries: 1.5 }, 'maxRetries is out of range'],
  ])('rejects %o', (override, message) => {
    expect(
      () =>
        new GatewayClient({
          baseUrl: 'http://gateway.test',
          apiKey: KEY,
          fetch: fakeFetch().fetch,
          ...override,
        }),
    ).toThrow(message);
  });

  it('rejects an invalid per-request option', async () => {
    const { client } = setup([() => json(COMPLETION)]);
    await expect(
      client.chat.completions.create({ model: 'd', messages }, { timeoutMs: -1 }),
    ).rejects.toThrow(RangeError);
  });

  it('uses the global fetch by default and requires one', () => {
    expect(() => new GatewayClient({ baseUrl: 'http://gateway.test', apiKey: KEY })).not.toThrow();
    vi.stubGlobal('fetch', undefined);
    try {
      expect(() => new GatewayClient({ baseUrl: 'http://gateway.test', apiKey: KEY })).toThrow(
        'No fetch implementation',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
