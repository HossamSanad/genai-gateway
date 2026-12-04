import { afterEach, describe, expect, it } from 'vitest';
import type { ChatChunk, ChatRequest } from '../../src/domain/index.js';
import { UpstreamError } from '../../src/errors.js';
import {
  OpenAiCompatibleProvider,
  estimatePromptTokens,
  estimateTokens,
  type CallContext,
} from '../../src/providers/index.js';
import { ManualClock } from '../helpers/clock.js';
import {
  FakeUpstream,
  closedPortUrl,
  dataEvent,
  hang,
  json,
  sse,
  sseThenDrop,
  type RecordedRequest,
} from '../helpers/fake-upstream.js';

const API_KEY = 'sk-test-0123456789abcdef';
let upstream: FakeUpstream;

afterEach(async () => {
  await upstream.close();
});

function provider(options: { apiKey?: string; baseUrl?: string; clock?: ManualClock } = {}) {
  return new OpenAiCompatibleProvider(
    {
      id: 'oai',
      type: 'openai-compatible',
      baseUrl: options.baseUrl ?? `${upstream.url}/v1`,
    },
    'apiKey' in options ? options.apiKey : API_KEY,
    { fetch: globalThis.fetch, clock: options.clock ?? new ManualClock() },
  );
}

const req: ChatRequest = {
  model: 'gpt-4o-mini',
  messages: [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Say hi' },
  ],
  temperature: 0.3,
  maxTokens: 64,
};
const ctx = (signal = new AbortController().signal): CallContext => ({ signal, requestId: 'r1' });

async function upstreamError(promise: Promise<unknown>): Promise<UpstreamError> {
  const error = await promise.catch((e: unknown) => e);
  if (!(error instanceof UpstreamError)) {
    throw new Error(`expected UpstreamError, got ${String(error)}`);
  }
  return error;
}

async function collect(stream: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const chunks: ChatChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function completion(overrides: Record<string, unknown> = {}) {
  return {
    id: 'chatcmpl-abc',
    object: 'chat.completion',
    created: 1733230000,
    model: 'gpt-4o-mini-2024-07-18',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'Hi!', refusal: null },
        logprobs: null,
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
    system_fingerprint: 'fp_123',
    ...overrides,
  };
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  dataEvent({
    id: 'chatcmpl-abc',
    object: 'chat.completion.chunk',
    created: 1733230000,
    model: 'gpt-4o-mini',
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
    usage: null,
  });

/** A realistic OpenAI stream with `stream_options.include_usage`. */
const OPENAI_STREAM = [
  chunk({ role: 'assistant', content: '', refusal: null }),
  chunk({ content: 'Hel' }),
  chunk({ content: 'lo' }),
  chunk({}, 'stop'),
  dataEvent({
    id: 'chatcmpl-abc',
    object: 'chat.completion.chunk',
    choices: [],
    usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
  }),
  'data: [DONE]\n\n',
];

describe('OpenAiCompatibleProvider.chat', () => {
  it('posts the translated request and maps the response', async () => {
    upstream = await FakeUpstream.start(json(200, completion()));
    const result = await provider().chat(req, ctx());
    expect(result).toEqual({
      content: 'Hi!',
      finishReason: 'stop',
      usage: { promptTokens: 12, completionTokens: 2, totalTokens: 14 },
    });
    const [sent] = upstream.requests;
    expect(sent?.method).toBe('POST');
    expect(sent?.path).toBe('/v1/chat/completions');
    expect(sent?.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(sent?.headers['content-type']).toBe('application/json');
    expect(sent?.body).toEqual({
      model: 'gpt-4o-mini',
      messages: req.messages,
      temperature: 0.3,
      max_tokens: 64,
      stream: false,
    });
  });

  it('sends no authorization header without a key and tolerates a trailing slash', async () => {
    upstream = await FakeUpstream.start(json(200, completion()));
    await provider({ apiKey: undefined, baseUrl: `${upstream.url}/v1/` }).chat(
      { model: 'llama3', messages: [{ role: 'user', content: 'x' }] },
      ctx(),
    );
    const [sent] = upstream.requests;
    expect(sent?.path).toBe('/v1/chat/completions');
    expect(sent?.headers.authorization).toBeUndefined();
    expect(sent?.body).toEqual({
      model: 'llama3',
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    });
  });

  it.each([
    ['stop', 'stop'],
    ['length', 'length'],
    ['content_filter', 'content_filter'],
    ['tool_calls', 'stop'],
    [null, 'stop'],
  ])('maps finish_reason %s to %s', async (upstreamReason, expected) => {
    upstream = await FakeUpstream.start(
      json(
        200,
        completion({
          choices: [{ index: 0, message: { content: null }, finish_reason: upstreamReason }],
        }),
      ),
    );
    const result = await provider().chat(req, ctx());
    expect(result.finishReason).toBe(expected);
    expect(result.content).toBe('');
  });

  it('estimates usage deterministically when the upstream omits it (Ollama, vLLM)', async () => {
    upstream = await FakeUpstream.start(json(200, completion({ usage: undefined })));
    const result = await provider().chat(req, ctx());
    const prompt = estimatePromptTokens(req.messages);
    expect(result.usage).toEqual({
      promptTokens: prompt,
      completionTokens: estimateTokens('Hi!'),
      totalTokens: prompt + estimateTokens('Hi!'),
    });
  });

  it.each([
    ['not JSON', '<html>502 Bad Gateway</html>'],
    ['no choices', JSON.stringify({ choices: [] })],
    ['wrong types', JSON.stringify({ choices: [{ message: { content: 42 } }] })],
  ])('treats a 200 with a malformed body (%s) as a server failure', async (_name, body) => {
    upstream = await FakeUpstream.start(json(200, body));
    const error = await upstreamError(provider().chat(req, ctx()));
    expect(error.kind).toBe('server');
    expect(error.status).toBeUndefined();
  });

  it.each([
    [400, 'client'],
    [401, 'auth'],
    [403, 'auth'],
    [404, 'not_found'],
    [422, 'client'],
    [408, 'timeout'],
    [429, 'rate_limited'],
    [500, 'server'],
    [503, 'server'],
  ] as const)('maps HTTP %i to kind %s', async (status, kind) => {
    upstream = await FakeUpstream.start(json(status, { error: { message: 'nope' } }));
    const error = await upstreamError(provider().chat(req, ctx()));
    expect(error.kind).toBe(kind);
    expect(error.status).toBe(status);
  });

  it('parses retry-after in seconds, as an HTTP-date, and retry-after-ms', async () => {
    const clock = new ManualClock(Date.UTC(2026, 0, 15, 12, 0, 0));
    upstream = await FakeUpstream.start(
      json(429, {}, { 'retry-after': '2' }),
      json(429, {}, { 'retry-after': 'Thu, 15 Jan 2026 12:00:07 GMT' }),
      json(429, {}, { 'retry-after': 'Thu, 15 Jan 2026 11:00:00 GMT' }),
      json(503, {}, { 'retry-after-ms': '1500', 'retry-after': '9' }),
      json(429, {}, { 'retry-after': 'soon' }),
    );
    const p = provider({ clock });
    const hints = [];
    for (let i = 0; i < 5; i++) hints.push((await upstreamError(p.chat(req, ctx()))).retryAfterMs);
    expect(hints).toEqual([2000, 7000, 0, 1500, undefined]);
  });

  it('keeps upstream error bodies out of the message apart from a redacted, bounded summary', async () => {
    upstream = await FakeUpstream.start(
      json(401, {
        error: {
          message: `Incorrect API key provided: ${API_KEY}. ${'Lorem ipsum. '.repeat(40)}`,
          type: 'invalid_request_error',
          code: 'invalid_api_key',
        },
      }),
      json(500, 'upstream exploded\n\twith   details'),
    );
    const first = await upstreamError(provider().chat(req, ctx()));
    expect(
      first.message.startsWith(
        'openai-compatible "oai": HTTP 401 (invalid_request_error/invalid_api_key: ' +
          'Incorrect API key provided: [redacted]. Lorem ipsum.',
      ),
    ).toBe(true);
    expect(first.message.endsWith('…)')).toBe(true);
    expect(first.message).not.toContain(API_KEY);
    expect(first.message.length).toBeLessThan(300);
    const second = await upstreamError(provider().chat(req, ctx()));
    expect(second.message).toBe(
      'openai-compatible "oai": HTTP 500 (upstream exploded with details)',
    );
  });

  it('reports an unreachable upstream as a network failure', async () => {
    upstream = await FakeUpstream.start(hang());
    const error = await upstreamError(
      provider({ baseUrl: await closedPortUrl() }).chat(req, ctx()),
    );
    expect(error.kind).toBe('network');
    expect(error.message).toContain('ECONNREFUSED');
  });

  it('rethrows the abort reason as is and closes the connection', async () => {
    upstream = await FakeUpstream.start(hang());
    const controller = new AbortController();
    const pending = provider().chat(req, ctx(controller.signal));
    await upstream.waitForRequests(1);
    const reason = new Error('client went away');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await upstream.requests[0]?.aborted;
  });

  it('rethrows the abort reason when aborted while the body is being read', async () => {
    let request: RecordedRequest | undefined;
    upstream = await FakeUpstream.start((r, res) => {
      request = r;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"choices": [');
    });
    let headersArrived!: () => void;
    const headers = new Promise<void>((resolve) => (headersArrived = resolve));
    const fetchSpy: typeof fetch = (...args) =>
      globalThis.fetch(...args).then((response) => {
        headersArrived();
        return response;
      });
    const p = new OpenAiCompatibleProvider(
      { id: 'oai', type: 'openai-compatible', baseUrl: upstream.url },
      undefined,
      { fetch: fetchSpy, clock: new ManualClock() },
    );
    const controller = new AbortController();
    const pending = p.chat(req, ctx(controller.signal));
    await headers;
    const reason = new Error('timeout from router');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await request?.aborted;
  });

  it('maps a connection dropped while reading the body to a network failure', async () => {
    upstream = await FakeUpstream.start((_r, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"choices": [', () => res.socket?.destroy());
    });
    const error = await upstreamError(provider().chat(req, ctx()));
    expect(error.kind).toBe('network');
  });
});

describe('OpenAiCompatibleProvider.chatStream', () => {
  it('requests usage in the stream and yields deltas, then done with upstream usage', async () => {
    upstream = await FakeUpstream.start(sse(OPENAI_STREAM));
    const chunks = await collect(provider().chatStream(req, ctx()));
    expect(chunks).toEqual([
      { type: 'delta', content: 'Hel' },
      { type: 'delta', content: 'lo' },
      {
        type: 'done',
        finishReason: 'stop',
        usage: { promptTokens: 9, completionTokens: 2, totalTokens: 11 },
      },
    ]);
    const [sent] = upstream.requests;
    expect(sent?.headers.accept).toBe('text/event-stream');
    expect(sent?.body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });

  it('survives events split at arbitrary byte boundaries, including inside UTF-8 and CRLF', async () => {
    const whole = Buffer.from(
      [chunk({ content: 'naïve 😀' }), chunk({}, 'length'), 'data: [DONE]\r\n\r\n']
        .join('')
        .replaceAll('\n\n', '\r\n\r\n'),
    );
    const parts: Buffer[] = [];
    // Hand-picked cuts: inside the 4-byte emoji, between \r and \n, and inside "data:".
    const emoji = whole.indexOf(Buffer.from('😀'));
    const crlf = whole.indexOf('\r\n') + 1;
    const cuts = [3, emoji + 1, emoji + 3, crlf].sort((a, b) => a - b);
    let start = 0;
    for (const cut of [...cuts, whole.length]) {
      parts.push(whole.subarray(start, cut));
      start = cut;
    }
    upstream = await FakeUpstream.start(async (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const part of parts) {
        await new Promise<void>((resolve) => {
          res.write(part, () => {
            resolve();
          });
        });
      }
      res.end();
    });
    const chunks = await collect(provider().chatStream(req, ctx()));
    expect(chunks.slice(0, 1)).toEqual([{ type: 'delta', content: 'naïve 😀' }]);
    expect(chunks[1]).toMatchObject({ type: 'done', finishReason: 'length' });
  });

  it('estimates usage when the stream carries none (older Ollama/vLLM builds)', async () => {
    upstream = await FakeUpstream.start(
      sse([chunk({ content: 'Hello there' }), chunk({}, 'stop'), 'data: [DONE]\n\n']),
    );
    const chunks = await collect(provider().chatStream(req, ctx()));
    const prompt = estimatePromptTokens(req.messages);
    expect(chunks.at(-1)).toEqual({
      type: 'done',
      finishReason: 'stop',
      usage: { promptTokens: prompt, completionTokens: 2, totalTokens: prompt + 2 },
    });
  });

  it('estimates a missing usage from the whole text, also when deltas split a word', async () => {
    const deltas = ['Hel', 'lo wor', 'ld', ', ', 'naï', 've!'];
    upstream = await FakeUpstream.start(
      sse([...deltas.map((content) => chunk({ content })), chunk({}, 'stop'), 'data: [DONE]\n\n']),
    );
    const chunks = await collect(provider().chatStream(req, ctx()));
    // Hello, world, ",", "na", "ï", "ve", "!" -- not the per-delta sum, which would count 10.
    expect(estimateTokens(deltas.join(''))).toBe(7);
    expect(chunks.at(-1)).toMatchObject({ type: 'done', usage: { completionTokens: 7 } });
  });

  it('fails a stream that ends cleanly before [DONE] instead of reporting success', async () => {
    upstream = await FakeUpstream.start(sse([chunk({ content: 'Hel' }), chunk({}, 'stop')]));
    const seen: ChatChunk[] = [];
    const error = await upstreamError(
      (async () => {
        for await (const c of provider().chatStream(req, ctx())) seen.push(c);
      })(),
    );
    expect(seen).toEqual([{ type: 'delta', content: 'Hel' }]);
    expect(error.kind).toBe('server');
    expect(error.message).toContain('before [DONE]');
  });

  it('maps a socket dropped mid-stream to a network failure', async () => {
    upstream = await FakeUpstream.start(sseThenDrop([chunk({ content: 'Hel' })]));
    const error = await upstreamError(collect(provider().chatStream(req, ctx())));
    expect(error.kind).toBe('network');
  });

  it.each([
    ['malformed JSON', 'data: {"choices": [\n\n'],
    ['wrong shape', dataEvent({ choices: [{ delta: { content: 7 } }] })],
    ['an error object', dataEvent({ error: { message: 'model crashed', type: 'server_error' } })],
  ])('treats %s inside the stream as a server failure', async (_name, bad) => {
    upstream = await FakeUpstream.start(sse([chunk({ content: 'ok' }), bad, 'data: [DONE]\n\n']));
    const error = await upstreamError(collect(provider().chatStream(req, ctx())));
    expect(error.kind).toBe('server');
  });

  it('fails an event that exceeds the size cap instead of buffering it', async () => {
    upstream = await FakeUpstream.start(
      sse([`data: {"choices": [{"delta": {"content": "${'x'.repeat(1024 * 1024)}"}}]}\n\n`], {
        end: false,
      }),
    );
    const error = await upstreamError(collect(provider().chatStream(req, ctx())));
    expect(error.kind).toBe('server');
    expect(error.message).toContain('SSE event exceeds');
    await upstream.requests[0]?.aborted;
  });

  it('maps an HTTP error status before the stream starts', async () => {
    upstream = await FakeUpstream.start(json(429, { error: {} }, { 'retry-after': '1' }));
    const error = await upstreamError(collect(provider().chatStream(req, ctx())));
    expect(error).toMatchObject({ kind: 'rate_limited', status: 429, retryAfterMs: 1000 });
  });

  it('closes the upstream connection when the consumer stops early', async () => {
    upstream = await FakeUpstream.start(sse([chunk({ content: 'Hel' })], { end: false }));
    for await (const c of provider().chatStream(req, ctx())) {
      expect(c).toEqual({ type: 'delta', content: 'Hel' });
      break;
    }
    await upstream.requests[0]?.aborted;
    expect(upstream.requests[0]?.wasAborted).toBe(true);
  });

  it('rethrows the abort reason mid-stream and closes the connection', async () => {
    upstream = await FakeUpstream.start(sse([chunk({ content: 'Hel' })], { end: false }));
    const controller = new AbortController();
    const iterator = provider().chatStream(req, ctx(controller.signal))[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'delta', content: 'Hel' },
    });
    const next = iterator.next();
    const reason = new Error('idle timeout');
    controller.abort(reason);
    await expect(next).rejects.toBe(reason);
    await upstream.requests[0]?.aborted;
  });
});
