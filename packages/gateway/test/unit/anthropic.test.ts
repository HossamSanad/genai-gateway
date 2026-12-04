import { afterEach, describe, expect, it } from 'vitest';
import type { ChatChunk, ChatRequest } from '../../src/domain/index.js';
import { UpstreamError } from '../../src/errors.js';
import { ANTHROPIC_VERSION, toAnthropicMessages } from '../../src/providers/anthropic.js';
import {
  AnthropicProvider,
  estimatePromptTokens,
  estimateTokens,
  type CallContext,
} from '../../src/providers/index.js';
import { ManualClock } from '../helpers/clock.js';
import { FakeUpstream, hang, json, sse, sseThenDrop } from '../helpers/fake-upstream.js';

const API_KEY = 'sk-ant-test-key';
let upstream: FakeUpstream;

const closeUpstream = async () => {
  await upstream.close();
};

function provider(defaultMaxTokens = 4096) {
  return new AnthropicProvider(
    {
      id: 'claude',
      type: 'anthropic',
      baseUrl: upstream.url,
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      defaultMaxTokens,
    },
    API_KEY,
    { fetch: globalThis.fetch, clock: new ManualClock() },
  );
}

const req: ChatRequest = {
  model: 'claude-sonnet-4-5',
  messages: [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Say hi' },
  ],
};
const ctx = (signal = new AbortController().signal): CallContext => ({ signal, requestId: 'r1' });

async function upstreamError(promise: Promise<unknown>): Promise<UpstreamError> {
  const error = await promise.catch((e: unknown) => e);
  if (!(error instanceof UpstreamError)) {
    throw new Error(`expected UpstreamError, got ${String(error)}`);
  }
  return error;
}

async function collect(stream: AsyncIterable<ChatChunk>, seen: ChatChunk[] = []) {
  for await (const chunk of stream) seen.push(chunk);
  return seen;
}

const event = (name: string, payload: Record<string, unknown>) =>
  `event: ${name}\ndata: ${JSON.stringify({ type: name, ...payload })}\n\n`;

const messageStart = event('message_start', {
  message: {
    id: 'msg_01',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-5',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: {
      input_tokens: 25,
      cache_creation_input_tokens: 3,
      cache_read_input_tokens: 2,
      output_tokens: 1,
    },
  },
});
const textDelta = (text: string) =>
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });

/** A transcript in the shape Anthropic documents for streaming Messages. */
const ANTHROPIC_STREAM = [
  messageStart,
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  event('ping', {}),
  textDelta('Hel'),
  textDelta('lo!'),
  event('content_block_stop', { index: 0 }),
  event('message_delta', {
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 15 },
  }),
  event('message_stop', {}),
];

describe('toAnthropicMessages', () => {
  it('lifts every system message into `system` and merges consecutive same-role turns', () => {
    expect(
      toAnthropicMessages([
        { role: 'system', content: 'A' },
        { role: 'user', content: 'u1' },
        { role: 'system', content: 'B' },
        { role: 'user', content: 'u2' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'u3' },
      ]),
    ).toEqual({
      system: 'A\n\nB',
      messages: [
        { role: 'user', content: 'u1\n\nu2' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'u3' },
      ],
    });
    expect(toAnthropicMessages([{ role: 'user', content: 'x' }]).system).toBeUndefined();
  });
});

describe('AnthropicProvider.chat', () => {
  afterEach(closeUpstream);

  it('posts to /v1/messages with Anthropic headers and the translated body', async () => {
    upstream = await FakeUpstream.start(
      json(200, {
        id: 'msg_01',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'Hi!' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 3 },
      }),
    );
    const result = await provider().chat({ ...req, temperature: 1.5 }, ctx());
    expect(result).toEqual({
      content: 'Hi!',
      finishReason: 'stop',
      usage: { promptTokens: 10, completionTokens: 3, totalTokens: 13 },
    });
    const [sent] = upstream.requests;
    expect(sent?.path).toBe('/v1/messages');
    expect(sent?.headers['x-api-key']).toBe(API_KEY);
    expect(sent?.headers['anthropic-version']).toBe(ANTHROPIC_VERSION);
    expect(sent?.headers.authorization).toBeUndefined();
    expect(sent?.body).toEqual({
      model: 'claude-sonnet-4-5',
      max_tokens: 4096,
      system: 'Be brief.',
      messages: [{ role: 'user', content: 'Say hi' }],
      // Clamped from 1.5: Anthropic's range is 0..1.
      temperature: 1,
    });
  });

  it('uses the client max_tokens, joins text blocks and counts cached input tokens', async () => {
    upstream = await FakeUpstream.start(
      json(200, {
        content: [
          { type: 'text', text: 'Part one. ' },
          { type: 'tool_use', id: 't', name: 'x', input: {} },
          { type: 'text', text: 'Part two.' },
        ],
        stop_reason: 'max_tokens',
        usage: {
          input_tokens: 5,
          cache_creation_input_tokens: 100,
          cache_read_input_tokens: 20,
          output_tokens: 7,
        },
      }),
    );
    const result = await provider().chat({ ...req, maxTokens: 7 }, ctx());
    expect(result).toEqual({
      content: 'Part one. Part two.',
      toolCalls: [{ id: 't', name: 'x', arguments: '{}' }],
      finishReason: 'length',
      usage: { promptTokens: 125, completionTokens: 7, totalTokens: 132 },
    });
    expect(upstream.requests[0]?.body).toMatchObject({ max_tokens: 7 });
  });

  it('sends the configured defaultMaxTokens when the client sets none', async () => {
    upstream = await FakeUpstream.start(
      json(200, {
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
    await provider(256).chat(req, ctx());
    await provider(256).chat({ ...req, maxTokens: 9 }, ctx());
    expect(upstream.requests.map((r) => (r.body as { max_tokens: number }).max_tokens)).toEqual([
      256, 9,
    ]);
  });

  it.each([
    ['end_turn', 'stop'],
    ['stop_sequence', 'stop'],
    ['tool_use', 'tool_calls'],
    ['pause_turn', 'stop'],
    ['max_tokens', 'length'],
    ['model_context_window_exceeded', 'length'],
    ['refusal', 'content_filter'],
  ])('maps stop_reason %s to %s', async (reason, expected) => {
    upstream = await FakeUpstream.start(
      json(200, { content: [], stop_reason: reason, usage: { input_tokens: 1, output_tokens: 0 } }),
    );
    expect((await provider().chat(req, ctx())).finishReason).toBe(expected);
  });

  it('estimates usage when it is missing', async () => {
    upstream = await FakeUpstream.start(
      json(200, { content: [{ type: 'text', text: 'Hi there' }], stop_reason: 'end_turn' }),
    );
    const prompt = estimatePromptTokens(req.messages);
    expect((await provider().chat(req, ctx())).usage).toEqual({
      promptTokens: prompt,
      completionTokens: estimateTokens('Hi there'),
      totalTokens: prompt + 2,
    });
  });

  it.each([
    [429, 'rate_limited'],
    [529, 'server'],
    [500, 'server'],
    [400, 'client'],
    [401, 'auth'],
    [403, 'auth'],
    [404, 'not_found'],
  ] as const)('maps HTTP %i to kind %s with a log-safe summary', async (status, kind) => {
    upstream = await FakeUpstream.start(
      json(
        status,
        { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
        { 'retry-after': '3' },
      ),
    );
    const error = await upstreamError(provider().chat(req, ctx()));
    expect(error).toMatchObject({ kind, status, retryAfterMs: 3000 });
    expect(error.retryable).toBe(kind === 'rate_limited' || kind === 'server');
    expect(error.message).toBe(`anthropic "claude": HTTP ${status} (overloaded_error: Overloaded)`);
  });

  it('treats a malformed 200 body as a server failure', async () => {
    upstream = await FakeUpstream.start(json(200, { content: 'not an array' }));
    expect((await upstreamError(provider().chat(req, ctx()))).kind).toBe('server');
  });

  it('rethrows the abort reason and closes the connection', async () => {
    upstream = await FakeUpstream.start(hang());
    const controller = new AbortController();
    const pending = provider().chat(req, ctx(controller.signal));
    await upstream.waitForRequests(1);
    const reason = new Error('gone');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await upstream.requests[0]?.aborted;
  });
});

describe('AnthropicProvider.chatStream', () => {
  afterEach(closeUpstream);

  it('yields text deltas and accumulates usage from message_start and message_delta', async () => {
    upstream = await FakeUpstream.start(sse(ANTHROPIC_STREAM));
    const chunks = await collect(provider().chatStream({ ...req, maxTokens: 50 }, ctx()));
    expect(chunks).toEqual([
      { type: 'delta', content: 'Hel' },
      { type: 'delta', content: 'lo!' },
      {
        type: 'done',
        finishReason: 'stop',
        usage: { promptTokens: 30, completionTokens: 15, totalTokens: 45 },
      },
    ]);
    expect(upstream.requests[0]?.body).toMatchObject({ stream: true, max_tokens: 50 });
    expect(upstream.requests[0]?.headers.accept).toBe('text/event-stream');
  });

  it('estimates missing output tokens from the whole streamed text, across delta boundaries', async () => {
    upstream = await FakeUpstream.start(
      sse([
        event('message_start', { message: { usage: { input_tokens: 4 } } }),
        textDelta('Hel'),
        textDelta('lo wor'),
        textDelta('ld!'),
        event('message_delta', { delta: { stop_reason: 'end_turn' } }),
        event('message_stop', {}),
      ]),
    );
    const chunks = await collect(provider().chatStream(req, ctx()));
    expect(chunks.at(-1)).toEqual({
      type: 'done',
      finishReason: 'stop',
      usage: { promptTokens: 4, completionTokens: estimateTokens('Hello world!'), totalTokens: 7 },
    });
  });

  it('maps the final stop reason and ignores non-text deltas and unknown events', async () => {
    upstream = await FakeUpstream.start(
      sse([
        messageStart,
        event('content_block_delta', {
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'hmm' },
        }),
        event('some_future_event', { anything: true }),
        // Without an `event:` line the payload type still decides.
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'x' } })}\n\n`,
        event('message_delta', {
          delta: { stop_reason: 'max_tokens' },
          usage: { output_tokens: 1 },
        }),
        event('message_stop', {}),
      ]),
    );
    const chunks = await collect(provider().chatStream(req, ctx()));
    expect(chunks).toEqual([
      { type: 'delta', content: 'x' },
      {
        type: 'done',
        finishReason: 'length',
        usage: { promptTokens: 30, completionTokens: 1, totalTokens: 31 },
      },
    ]);
  });

  it.each([
    ['overloaded_error', 'server'],
    ['api_error', 'server'],
    ['rate_limit_error', 'rate_limited'],
    ['invalid_request_error', 'client'],
    ['authentication_error', 'auth'],
    ['permission_error', 'auth'],
    ['not_found_error', 'not_found'],
    ['something_new', 'server'],
  ] as const)('turns a mid-stream %s event into a %s failure', async (type, kind) => {
    upstream = await FakeUpstream.start(
      sse([
        messageStart,
        textDelta('Hel'),
        event('error', { error: { type, message: 'Overloaded' } }),
      ]),
    );
    const seen: ChatChunk[] = [];
    const error = await upstreamError(collect(provider().chatStream(req, ctx()), seen));
    expect(seen).toEqual([{ type: 'delta', content: 'Hel' }]);
    expect(error.kind).toBe(kind);
    expect(error.message).toBe(`anthropic "claude": error event in stream (${type}: Overloaded)`);
  });

  it('fails a stream that ends before message_stop', async () => {
    upstream = await FakeUpstream.start(sse([messageStart, textDelta('Hel')]));
    const error = await upstreamError(collect(provider().chatStream(req, ctx())));
    expect(error.kind).toBe('server');
    expect(error.message).toContain('before message_stop');
  });

  it('maps a socket dropped mid-stream to a network failure', async () => {
    upstream = await FakeUpstream.start(sseThenDrop([messageStart, textDelta('Hel')]));
    expect((await upstreamError(collect(provider().chatStream(req, ctx())))).kind).toBe('network');
  });

  it.each([
    ['malformed JSON', 'event: content_block_delta\ndata: {"type": "content_block_delta"\n\n'],
    ['a wrong shape', event('content_block_delta', { delta: 'text' })],
  ])('treats %s as a server failure', async (_name, bad) => {
    upstream = await FakeUpstream.start(sse([messageStart, bad, event('message_stop', {})]));
    expect((await upstreamError(collect(provider().chatStream(req, ctx())))).kind).toBe('server');
  });

  it('closes the upstream connection when the consumer stops early', async () => {
    upstream = await FakeUpstream.start(sse([messageStart, textDelta('Hel')], { end: false }));
    for await (const c of provider().chatStream(req, ctx())) {
      expect(c.type).toBe('delta');
      break;
    }
    await upstream.requests[0]?.aborted;
  });
});
