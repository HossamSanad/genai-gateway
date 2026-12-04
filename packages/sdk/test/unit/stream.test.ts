import { describe, expect, it, vi } from 'vitest';
import {
  GatewayAbortError,
  GatewayApiError,
  GatewayClient,
  GatewayConnectionError,
  GatewayError,
  GatewayProtocolError,
  GatewayTimeoutError,
  type ChatCompletionChunk,
  type ChatCompletionStream,
  type GatewayClientOptions,
} from '../../src/index.js';
import { ManualClock } from '../helpers/clock.js';
import {
  ControlledBody,
  chunk,
  envelope,
  fakeFetch,
  flush,
  json,
  sse,
  type Handler,
} from '../helpers/fake-fetch.js';

const messages = [{ role: 'user', content: 'hi' }] as const;

function setup(handlers: Handler[], options: Partial<GatewayClientOptions> = {}) {
  const fake = fakeFetch(...handlers);
  const clock = new ManualClock();
  const client = new GatewayClient({
    baseUrl: 'http://gateway.test',
    apiKey: 'gk_unit',
    fetch: fake.fetch,
    clock,
    random: () => 0,
    ...options,
  });
  const open = (): Promise<ChatCompletionStream> =>
    client.chat.completions.create({ model: 'default', messages, stream: true });
  return { client, clock, requests: fake.requests, open };
}

const WELL_FORMED = [
  `data: ${chunk('Hel')}\n\n`,
  `data: ${chunk('lo')}\n\n`,
  `data: ${chunk(undefined, 'stop')}\n\n`,
  'data: [DONE]\n\n',
].join('');

async function drain(stream: AsyncIterable<ChatCompletionChunk>): Promise<ChatCompletionChunk[]> {
  const chunks: ChatCompletionChunk[] = [];
  for await (const c of stream) chunks.push(c);
  return chunks;
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (error: unknown) => error,
  );
}

describe('streaming', () => {
  it('asks for an event stream and yields typed chunks until [DONE]', async () => {
    const { open, requests } = setup([() => sse(WELL_FORMED)]);
    const chunks = await drain(await open());
    expect(chunks.map((c) => c.choices[0]?.delta.content)).toEqual(['Hel', 'lo', undefined]);
    expect(requests[0]?.headers.get('accept')).toBe('text/event-stream');
    expect(requests[0]?.body).toMatchObject({ stream: true });
  });

  it('collects text, finish reason and usage', async () => {
    const { open } = setup([() => sse(WELL_FORMED)]);
    expect(await (await open()).collect()).toEqual({
      id: 'chatcmpl-req-1',
      model: 'default',
      created: 1,
      text: 'Hello',
      toolCalls: [],
      finishReason: 'stop',
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
  });

  it('collects tool calls from interleaved fragments, in index order', async () => {
    const toolChunk = (toolCalls: unknown[], finish: string | null = null) =>
      JSON.stringify({
        ...(JSON.parse(chunk(undefined)) as object),
        choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: finish }],
        ...(finish ? { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } } : {}),
      });
    const body = [
      toolChunk([{ index: 1, id: 'b', type: 'function', function: { name: 'g', arguments: '' } }]),
      toolChunk([
        { index: 0, id: 'a', type: 'function', function: { name: 'f', arguments: '{"x"' } },
      ]),
      toolChunk([{ index: 1, function: { arguments: '{}' } }]),
      toolChunk([{ index: 0, function: { arguments: ':1}' } }]),
      toolChunk([], 'tool_calls'),
    ]
      .map((c) => `data: ${c}\n\n`)
      .join('');
    const { open } = setup([() => sse(`${body}data: [DONE]\n\n`)]);
    expect(await (await open()).collect()).toMatchObject({
      text: '',
      toolCalls: [
        { id: 'a', name: 'f', arguments: '{"x":1}' },
        { id: 'b', name: 'g', arguments: '{}' },
      ],
      finishReason: 'tool_calls',
    });
  });

  it('fails collect() on a tool call that never got an id or name', async () => {
    const orphan = JSON.stringify({
      ...(JSON.parse(chunk(undefined)) as object),
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] },
          finish_reason: null,
        },
      ],
    });
    const { open } = setup([() => sse(`data: ${orphan}\n\n${WELL_FORMED}`)]);
    expect(await failure((await open()).collect())).toBeInstanceOf(GatewayProtocolError);
  });

  it('ignores choices other than 0 when collecting', async () => {
    const other = JSON.stringify({
      ...(JSON.parse(chunk('x')) as object),
      choices: [{ index: 1, delta: { content: 'x' }, finish_reason: null }],
    });
    const { open } = setup([() => sse(`data: ${other}\n\n${WELL_FORMED}`)]);
    expect((await (await open()).collect()).text).toBe('Hello');
  });

  it('fails collect() when the final chunk is missing', async () => {
    const { open } = setup([() => sse(`data: ${chunk('a')}\n\ndata: [DONE]\n\n`)]);
    expect(await failure((await open()).collect())).toBeInstanceOf(GatewayProtocolError);
    const empty = setup([() => sse('data: [DONE]\n\n')]);
    expect(await failure((await empty.open()).collect())).toBeInstanceOf(GatewayProtocolError);
  });

  it('stops at [DONE] and cancels whatever follows', async () => {
    const body = new ControlledBody();
    const { open } = setup([() => sse(body.stream)]);
    body.push(`data: ${chunk('a')}\n\ndata: [DONE]\n\ndata: ${chunk('late')}\n\n`);
    const chunks = await drain(await open());
    expect(chunks).toHaveLength(1);
    expect(body.cancelled).toBe(true);
  });

  it('throws an error event from the gateway as a typed error', async () => {
    const error = {
      error: {
        type: 'upstream_error',
        code: 'upstream_timeout',
        message: 'All targets timed out.',
        request_id: 'req-7',
      },
    };
    const { open } = setup([
      () => sse(`data: ${chunk('a')}\n\ndata: ${JSON.stringify(error)}\n\n`, { 'x-trace-id': 't' }),
    ]);
    const stream = await open();
    const received: ChatCompletionChunk[] = [];
    const thrown = await failure(
      (async () => {
        for await (const c of stream) received.push(c);
      })(),
    );
    expect(received).toHaveLength(1);
    expect(thrown).toBeInstanceOf(GatewayApiError);
    expect(thrown).toMatchObject({
      status: 504,
      code: 'upstream_timeout',
      requestId: 'req-7',
      traceId: 't',
      inStream: true,
      retryAfterMs: undefined,
      message: 'The stream failed: upstream_timeout: All targets timed out.',
    });
  });

  it('maps an error event with an unknown code to status 500', async () => {
    const event = JSON.stringify({ error: { code: 'new', message: 'm' } });
    const { open } = setup([() => sse(`data: ${event}\n\n`)]);
    expect(await failure(drain(await open()))).toMatchObject({ status: 500, code: undefined });
  });

  it('treats a stream that ends without [DONE] as incomplete', async () => {
    const { open } = setup([() => sse(`data: ${chunk('a')}\n\n`)]);
    const error = await failure(drain(await open()));
    expect(error).toBeInstanceOf(GatewayProtocolError);
    expect((error as Error).message).toContain('without [DONE]');
  });

  it('dispatches a final [DONE] that lacks its blank line', async () => {
    const { open } = setup([() => sse(`data: ${chunk('a')}\n\ndata: [DONE]`)]);
    expect(await drain(await open())).toHaveLength(1);
  });

  it.each([
    ['malformed JSON', 'data: {"id":\n\n'],
    ['a payload that is not a chunk', 'data: {"object":"other"}\n\n'],
    ['a primitive payload', 'data: 42\n\n'],
  ])('rejects %s', async (_name, text) => {
    const { open } = setup([() => sse(text)]);
    expect(await failure(drain(await open()))).toBeInstanceOf(GatewayProtocolError);
  });

  it('rejects a success response that is not an event stream, and cancels its body', async () => {
    const body = new ControlledBody();
    const { open, requests } = setup([
      () => new Response(body.stream, { headers: { 'content-type': 'application/json' } }),
    ]);
    const error = await failure(open());
    expect(error).toBeInstanceOf(GatewayProtocolError);
    expect((error as Error).message).toBe('Expected an event stream, got "application/json".');
    expect(body.cancelled).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it('rejects a success response without a body or content type', async () => {
    const { open } = setup([() => new Response(null, { status: 200 })]);
    expect(await failure(open())).toBeInstanceOf(GatewayProtocolError);
  });

  it('retries a failure that happens before the stream starts', async () => {
    const { client, requests } = setup([
      () => envelope('rate_limit_exceeded', 429, { 'retry-after': '0' }),
      () => sse(WELL_FORMED, { 'x-gateway-provider': 'mock' }),
    ]);
    const { data: stream, meta } = await client.chat.completions
      .create({ model: 'd', messages, stream: true })
      .withMeta();
    expect(meta).toMatchObject({ attempts: 2, provider: 'mock' });
    expect(await drain(stream)).toHaveLength(3);
    expect(requests).toHaveLength(2);
  });

  it('can be iterated only once', async () => {
    const { open } = setup([() => sse(WELL_FORMED)]);
    const stream = await open();
    await drain(stream);
    expect(() => stream[Symbol.asyncIterator]()).toThrow(GatewayError);
  });
});

describe('stream cancellation', () => {
  it('cancels the body and aborts the request when the consumer breaks out', async () => {
    const body = new ControlledBody();
    const { open, requests } = setup([() => sse(body.stream)]);
    body.push(`data: ${chunk('a')}\n\ndata: ${chunk('b')}\n\n`);
    for await (const c of await open()) {
      expect(c.choices[0]?.delta.content).toBe('a');
      break;
    }
    expect(body.cancelled).toBe(true);
    expect(requests[0]?.signal.aborted).toBe(true);
  });

  it('abort() fails a pending read with the reason as cause', async () => {
    const body = new ControlledBody();
    const { open } = setup([() => sse(body.stream)]);
    const stream = await open();
    const iterator = stream[Symbol.asyncIterator]();
    const pending = iterator.next();
    stream.abort('user left');
    const error = await failure(pending);
    expect(error).toBeInstanceOf(GatewayAbortError);
    expect((error as GatewayAbortError).cause).toBe('user left');
    expect(body.cancelled).toBe(true);
  });

  it('abort() before iterating releases the body; iterating then is an error', async () => {
    const body = new ControlledBody();
    const { open, requests } = setup([() => sse(body.stream)]);
    const stream = await open();
    stream.abort();
    await flush();
    expect(body.cancelled).toBe(true);
    expect(requests[0]?.signal.aborted).toBe(true);
    expect(() => stream[Symbol.asyncIterator]()).toThrow('consumed only once');
  });

  it('the caller signal aborts an open stream and is detached afterwards', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const body = new ControlledBody();
    const { client } = setup([() => sse(body.stream)]);
    const stream = await client.chat.completions.create(
      { model: 'd', messages, stream: true },
      { signal: controller.signal },
    );
    body.push(`data: ${chunk('a')}\n\n`);
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    const pending = iterator.next();
    controller.abort();
    expect(await failure(pending)).toBeInstanceOf(GatewayAbortError);
    expect(remove).toHaveBeenCalled();
    expect(body.cancelled).toBe(true);
  });

  it('applies timeoutMs as an idle timeout between chunks, not to the whole stream', async () => {
    const body = new ControlledBody();
    const { open, clock } = setup([() => sse(body.stream)], { timeoutMs: 1000 });
    const stream = await open();
    const iterator = stream[Symbol.asyncIterator]();

    body.push(`data: ${chunk('a')}\n\n`);
    await iterator.next();
    // The consumer holds the chunk: no timer runs meanwhile.
    expect(clock.pending).toEqual([]);

    const second = iterator.next();
    await vi.waitFor(() => {
      expect(clock.pending).toEqual([1000]);
    });
    clock.advance(999);
    body.push(`data: ${chunk('b')}\n\n`);
    expect((await second).value).toMatchObject({ choices: [{ delta: { content: 'b' } }] });

    const third = iterator.next();
    await vi.waitFor(() => {
      expect(clock.pending).toEqual([1000]);
    });
    clock.advance(1000);
    const error = await failure(third);
    expect(error).toBeInstanceOf(GatewayTimeoutError);
    expect(body.cancelled).toBe(true);
  });

  it('reports a connection lost mid-stream', async () => {
    const body = new ControlledBody();
    const { open } = setup([() => sse(body.stream)]);
    const stream = await open();
    body.push(`data: ${chunk('a')}\n\n`);
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    body.error(new TypeError('terminated'));
    const error = await failure(iterator.next());
    expect(error).toBeInstanceOf(GatewayConnectionError);
    expect((error as Error).cause).toBeInstanceOf(TypeError);
  });

  it('a non-streaming create() never returns a stream', async () => {
    const { client } = setup([() => json({ object: 'chat.completion', choices: [] })]);
    const result = await client.chat.completions.create({ model: 'd', messages, stream: false });
    expect(result.object).toBe('chat.completion');
  });
});
