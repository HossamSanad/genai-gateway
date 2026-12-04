import fc from 'fast-check';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ChatChunk, ChatMessage, ChatRequest, ToolCall } from '../../src/domain/index.js';
import { GatewayError, UpstreamError } from '../../src/errors.js';
import {
  toAnthropicMessages,
  type AnthropicBlock,
  type AnthropicMessage,
} from '../../src/providers/anthropic.js';
import {
  AnthropicProvider,
  estimateCompletionTokens,
  type CallContext,
} from '../../src/providers/index.js';
import { ManualClock } from '../helpers/clock.js';
import {
  FakeUpstream,
  json,
  sse,
  sseThenDrop,
  type RecordedRequest,
} from '../helpers/fake-upstream.js';

let upstream: FakeUpstream;

function provider() {
  return new AnthropicProvider(
    {
      id: 'claude',
      type: 'anthropic',
      baseUrl: upstream.url,
      apiKeyEnv: 'K',
      defaultMaxTokens: 1024,
    },
    'sk-ant-test',
    { fetch: globalThis.fetch, clock: new ManualClock() },
  );
}

const ctx = (): CallContext => ({ signal: new AbortController().signal, requestId: 'r1' });

async function collect(
  stream: AsyncIterable<ChatChunk>,
  seen: ChatChunk[] = [],
): Promise<ChatChunk[]> {
  for await (const chunk of stream) seen.push(chunk);
  return seen;
}

const event = (name: string, payload: Record<string, unknown>) =>
  `event: ${name}\ndata: ${JSON.stringify({ type: name, ...payload })}\n\n`;

const weather = {
  name: 'get_weather',
  description: 'Current weather',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
};
const base: ChatRequest = {
  model: 'claude-sonnet-4-5',
  messages: [{ role: 'user', content: 'Weather in Berlin?' }],
  tools: [weather, { name: 'get_time' }],
};

describe('toAnthropicMessages with tools', () => {
  it('turns calls into tool_use blocks and results into one user turn with the following text', () => {
    expect(
      toAnthropicMessages([
        { role: 'system', content: 'S' },
        { role: 'user', content: 'Weather in Berlin and Paris?' },
        {
          role: 'assistant',
          content: 'Checking.',
          toolCalls: [
            { id: 'toolu_1', name: 'get_weather', arguments: '{"city":"Berlin"}' },
            { id: 'toolu_2', name: 'get_weather', arguments: ' {"city":"Paris"} ' },
          ],
        },
        { role: 'tool', toolCallId: 'toolu_1', content: '21 C' },
        { role: 'tool', toolCallId: 'toolu_2', content: '' },
        { role: 'user', content: 'And tomorrow?' },
        { role: 'user', content: 'Briefly.' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'toolu_3', name: 'get_time', arguments: '{}' }],
        },
        { role: 'tool', toolCallId: 'toolu_3', content: '12:00' },
      ]),
    ).toEqual({
      system: 'S',
      messages: [
        { role: 'user', content: 'Weather in Berlin and Paris?' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking.' },
            { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Berlin' } },
            { type: 'tool_use', id: 'toolu_2', name: 'get_weather', input: { city: 'Paris' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: '21 C' },
            { type: 'tool_result', tool_use_id: 'toolu_2' },
            { type: 'text', text: 'And tomorrow?\n\nBriefly.' },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_3', name: 'get_time', input: {} }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_3', content: '12:00' }],
        },
      ],
    });
  });

  it('rejects arguments that are not a JSON object as validation_failed, before any call', () => {
    for (const args of ['{"city":', '[1]', '"text"', '']) {
      const error = (() => {
        try {
          toAnthropicMessages([
            {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 'a', name: 'f', arguments: args }],
            },
          ]);
        } catch (e) {
          return e;
        }
        return undefined;
      })();
      expect(error).toBeInstanceOf(GatewayError);
      expect((error as GatewayError).code).toBe('validation_failed');
    }
  });
});

describe('AnthropicProvider request translation for tools', () => {
  afterEach(async () => {
    await upstream.close();
  });
  const ok = json(200, {
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const sent = async (req: ChatRequest) => {
    upstream = await FakeUpstream.start(ok);
    await provider().chat(req, ctx());
    return upstream.requests[0]?.body as Record<string, unknown>;
  };

  it('sends tools with input_schema, defaulting to an empty object schema, and no strict', async () => {
    const body = await sent({
      ...base,
      tools: [
        { ...weather, strict: true },
        { name: 'get_time' },
        { name: 'loose', parameters: { properties: {} } },
      ],
    });
    expect(body.tools).toEqual([
      { name: 'get_weather', description: 'Current weather', input_schema: weather.parameters },
      { name: 'get_time', input_schema: { type: 'object', properties: {} } },
      { name: 'loose', input_schema: { type: 'object', properties: {} } },
    ]);
    expect(body).not.toHaveProperty('tool_choice');
  });

  it.each([
    [{ toolChoice: 'auto' }, { type: 'auto' }],
    [{ toolChoice: 'required' }, { type: 'any' }],
    [{ toolChoice: { name: 'get_time' } }, { type: 'tool', name: 'get_time' }],
    [{ toolChoice: 'none' }, { type: 'none' }],
    [{ parallelToolCalls: false }, { type: 'auto', disable_parallel_tool_use: true }],
    [
      { toolChoice: 'required', parallelToolCalls: false },
      { type: 'any', disable_parallel_tool_use: true },
    ],
    [{ toolChoice: 'none', parallelToolCalls: false }, { type: 'none' }],
    [{ parallelToolCalls: true }, undefined],
  ] as [Partial<ChatRequest>, unknown][])('maps %j to tool_choice %j', async (extra, expected) => {
    const body = await sent({ ...base, ...extra });
    expect(body.tool_choice).toEqual(expected);
  });

  it('does not call the upstream when history arguments are not a JSON object', async () => {
    upstream = await FakeUpstream.start(ok);
    const error = await provider()
      .chat(
        {
          ...base,
          messages: [
            {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 'a', name: 'f', arguments: '{bad' }],
            },
            { role: 'tool', toolCallId: 'a', content: 'x' },
          ],
        },
        ctx(),
      )
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayError);
    expect(upstream.requests).toHaveLength(0);
  });
});

describe('AnthropicProvider tool responses', () => {
  afterEach(async () => {
    await upstream.close();
  });

  it('turns tool_use blocks into calls with re-serialised input, and tool_use into tool_calls', async () => {
    upstream = await FakeUpstream.start(
      json(200, {
        id: 'msg_01',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [
          { type: 'text', text: 'Let me check both.' },
          {
            type: 'tool_use',
            id: 'toolu_01A',
            name: 'get_weather',
            input: { city: 'Berlin', unit: 'c' },
          },
          { type: 'tool_use', id: 'toolu_01B', name: 'get_time', input: {} },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 300, output_tokens: 90 },
      }),
    );
    expect(await provider().chat(base, ctx())).toEqual({
      content: 'Let me check both.',
      toolCalls: [
        { id: 'toolu_01A', name: 'get_weather', arguments: '{"city":"Berlin","unit":"c"}' },
        { id: 'toolu_01B', name: 'get_time', arguments: '{}' },
      ],
      finishReason: 'tool_calls',
      usage: { promptTokens: 300, completionTokens: 90, totalTokens: 390 },
    });
  });

  it('rejects a tool_use block without id or name', async () => {
    upstream = await FakeUpstream.start(
      json(200, { content: [{ type: 'tool_use', name: 'f', input: {} }], stop_reason: 'tool_use' }),
    );
    const error = await provider()
      .chat(base, ctx())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
  });

  it('estimates completion usage from text and calls when output tokens are missing', async () => {
    upstream = await FakeUpstream.start(
      json(200, {
        content: [{ type: 'tool_use', id: 't', name: 'f', input: { a: 1 } }],
        stop_reason: 'tool_use',
      }),
    );
    const res = await provider().chat(base, ctx());
    expect(res.usage.completionTokens).toBe(estimateCompletionTokens(res));
  });
});

/** A streamed response in Anthropic's documented shape: text, then two tool_use blocks. */
const TOOL_STREAM = [
  event('message_start', {
    message: {
      id: 'msg_01',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [],
      stop_reason: null,
      usage: { input_tokens: 472, output_tokens: 2 },
    },
  }),
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  event('content_block_delta', {
    index: 0,
    delta: { type: 'text_delta', text: 'Okay, let me check.' },
  }),
  event('content_block_stop', { index: 0 }),
  event('content_block_start', {
    index: 1,
    content_block: { type: 'tool_use', id: 'toolu_01A', name: 'get_weather', input: {} },
  }),
  event('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '' } }),
  event('content_block_delta', {
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '{"city": "Ber' },
  }),
  event('ping', {}),
  event('content_block_delta', {
    index: 1,
    delta: { type: 'input_json_delta', partial_json: 'lin"}' },
  }),
  event('content_block_stop', { index: 1 }),
  event('content_block_start', {
    index: 2,
    content_block: { type: 'tool_use', id: 'toolu_01B', name: 'get_time', input: {} },
  }),
  event('content_block_stop', { index: 2 }),
  event('message_delta', {
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 89 },
  }),
  event('message_stop', {}),
];

describe('AnthropicProvider streamed tool calls', () => {
  afterEach(async () => {
    await upstream.close();
  });

  it('numbers tool calls independently of block indexes and closes an input-less call with {}', async () => {
    upstream = await FakeUpstream.start(sse(TOOL_STREAM));
    expect(await collect(provider().chatStream(base, ctx()))).toEqual([
      { type: 'delta', content: 'Okay, let me check.' },
      {
        type: 'tool_call_delta',
        index: 0,
        id: 'toolu_01A',
        name: 'get_weather',
        argumentsDelta: '',
      },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '{"city": "Ber' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: 'lin"}' },
      { type: 'tool_call_delta', index: 1, id: 'toolu_01B', name: 'get_time', argumentsDelta: '' },
      { type: 'tool_call_delta', index: 1, argumentsDelta: '{}' },
      {
        type: 'done',
        finishReason: 'tool_calls',
        usage: { promptTokens: 472, completionTokens: 89, totalTokens: 561 },
      },
    ]);
  });

  it('skips thinking blocks without counting them as tool calls', async () => {
    upstream = await FakeUpstream.start(
      sse([
        event('message_start', { message: { usage: { input_tokens: 9 } } }),
        event('content_block_start', {
          index: 0,
          content_block: { type: 'thinking', thinking: '' },
        }),
        event('content_block_delta', {
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'hmm' },
        }),
        event('content_block_stop', { index: 0 }),
        event('content_block_start', {
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'f', input: {} },
        }),
        event('content_block_delta', {
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"a":1}' },
        }),
        event('content_block_stop', { index: 1 }),
        event('message_delta', { delta: { stop_reason: 'tool_use' } }),
        event('message_stop', {}),
      ]),
    );
    const chunks = await collect(provider().chatStream(base, ctx()));
    expect(chunks.slice(0, 2)).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'toolu_1', name: 'f', argumentsDelta: '' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '{"a":1}' },
    ]);
    // No output_tokens in message_delta: estimated from the streamed call.
    expect(chunks.at(-1)).toMatchObject({
      usage: {
        completionTokens: estimateCompletionTokens({
          content: '',
          toolCalls: [{ id: 'toolu_1', name: 'f', arguments: '{"a":1}' }],
        }),
      },
    });
  });

  it.each([
    [
      'input_json_delta for an unknown block',
      [
        event('content_block_delta', {
          index: 7,
          delta: { type: 'input_json_delta', partial_json: '{}' },
        }),
      ],
    ],
    [
      'tool_use without an id',
      [
        event('content_block_start', {
          index: 1,
          content_block: { type: 'tool_use', name: 'f', input: {} },
        }),
      ],
    ],
    [
      'a repeated block index',
      [
        event('content_block_start', {
          index: 1,
          content_block: { type: 'tool_use', id: 'a', name: 'f', input: {} },
        }),
        event('content_block_start', {
          index: 1,
          content_block: { type: 'tool_use', id: 'b', name: 'g', input: {} },
        }),
      ],
    ],
  ])('fails on %s', async (_name, events) => {
    upstream = await FakeUpstream.start(
      sse([TOOL_STREAM[0] ?? '', ...events, event('message_stop', {})]),
    );
    const error = await collect(provider().chatStream(base, ctx())).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).kind).toBe('server');
  });

  it('fails a stream cut off inside a tool call instead of completing it', async () => {
    upstream = await FakeUpstream.start(sse(TOOL_STREAM.slice(0, 7)));
    const seen: ChatChunk[] = [];
    const error = await collect(provider().chatStream(base, ctx()), seen).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).message).toContain('message_stop');
    expect(seen.at(-1)).toMatchObject({ type: 'tool_call_delta', argumentsDelta: '{"city": "Ber' });

    await upstream.close();
    upstream = await FakeUpstream.start(sseThenDrop(TOOL_STREAM.slice(0, 7)));
    const dropped = await collect(provider().chatStream(base, ctx())).catch((e: unknown) => e);
    expect((dropped as UpstreamError).kind).toBe('network');
  });
});

// ---------------------------------------------------------------------------------------------
// Property: any valid OpenAI-shaped history translates to an Anthropic request that alternates
// roles, keeps every call's id, name and argument object, and puts each result first in the
// user turn right after its call; an upstream echoing the request's tool_use blocks back yields
// the same calls.

const jsonValue = fc.jsonValue({ maxDepth: 2 });
const argsArb = fc.dictionary(fc.string({ maxLength: 5 }), jsonValue, { maxKeys: 3 });
const textArb = fc.string({ minLength: 1, maxLength: 8 });

const historyArb = fc
  .array(
    fc.oneof(
      textArb.map((content): ChatMessage[] => [{ role: 'user', content }]),
      textArb.map((content): ChatMessage[] => [{ role: 'system', content }]),
      textArb.map((content): ChatMessage[] => [{ role: 'assistant', content }]),
      fc
        .tuple(
          fc.option(textArb, { nil: undefined }),
          fc.array(
            fc.tuple(
              fc.constantFrom('f', 'get_time', 'lookup'),
              argsArb,
              fc.option(textArb, { nil: '' }),
            ),
            { minLength: 1, maxLength: 3 },
          ),
          fc.boolean(),
        )
        .map(([text, calls, reverse]): ChatMessage[] => {
          const toolCalls = calls.map(([name, args], i) => ({
            id: `toolu_${i}`,
            name,
            arguments: JSON.stringify(args),
          }));
          const results = calls.map(([, , result], i): ChatMessage => ({
            role: 'tool',
            toolCallId: `toolu_${i}`,
            content: result,
          }));
          return [
            { role: 'assistant', content: text ?? '', toolCalls },
            ...(reverse ? results.reverse() : results),
          ];
        }),
    ),
    { minLength: 1, maxLength: 6 },
  )
  // Ids unique across the conversation, as providers issue them.
  .map((turns) => {
    let n = 0;
    return turns.flatMap((messages) => {
      const renamed = new Map<string, string>();
      return messages.map((message): ChatMessage => {
        if (message.role === 'assistant' && message.toolCalls) {
          return {
            ...message,
            toolCalls: message.toolCalls.map((call) => {
              const id = `toolu_${n++}`;
              renamed.set(call.id, id);
              return { ...call, id };
            }),
          };
        }
        if (message.role === 'tool')
          return { ...message, toolCallId: renamed.get(message.toolCallId) ?? '' };
        return message;
      });
    });
  });

const blocksOf = (message: AnthropicMessage): AnthropicBlock[] =>
  typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;

describe('Anthropic translation invariants', () => {
  let echo: FakeUpstream;
  beforeAll(async () => {
    echo = await FakeUpstream.start((req: RecordedRequest, res) => {
      const body = req.body as { messages: AnthropicMessage[] };
      const content = body.messages.flatMap(blocksOf).filter((b) => b.type === 'tool_use');
      json(200, { content, stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } })(
        req,
        res,
      );
    });
  });
  afterAll(async () => {
    await echo.close();
  });

  it('alternates roles, keeps ids, names and argument objects, and places results right after their calls', async () => {
    await fc.assert(
      fc.asyncProperty(historyArb, async (messages) => {
        const { messages: turns } = toAnthropicMessages(messages);
        for (let i = 1; i < turns.length; i += 1)
          expect(turns[i]?.role).not.toBe(turns[i - 1]?.role);

        const calls = messages.flatMap((m) => (m.role === 'assistant' ? (m.toolCalls ?? []) : []));
        const uses = turns.flatMap(blocksOf).filter((b) => b.type === 'tool_use');
        expect(uses).toEqual(
          calls.map((c) => ({
            type: 'tool_use',
            id: c.id,
            name: c.name,
            input: JSON.parse(c.arguments) as unknown,
          })),
        );
        for (const [i, turn] of turns.entries()) {
          const blocks = blocksOf(turn);
          const results = blocks.filter((b) => b.type === 'tool_result');
          if (results.length === 0) continue;
          expect(turn.role).toBe('user');
          // Results come before any text in their turn...
          expect(blocks.slice(0, results.length)).toEqual(results);
          // ...and answer exactly the calls of the assistant turn right before.
          const previous = turns[i - 1];
          const ids = previous
            ? blocksOf(previous).flatMap((b) => (b.type === 'tool_use' ? [b.id] : []))
            : [];
          expect(results.map((r) => r.tool_use_id).sort()).toEqual([...ids].sort());
        }

        const echoed = new AnthropicProvider(
          {
            id: 'claude',
            type: 'anthropic',
            baseUrl: echo.url,
            apiKeyEnv: 'K',
            defaultMaxTokens: 16,
          },
          'k',
          { fetch: globalThis.fetch, clock: new ManualClock() },
        );
        const res = await echoed.chat({ model: 'm', messages }, ctx());
        const back: readonly ToolCall[] = res.toolCalls ?? [];
        expect(back.map((c) => [c.id, c.name, JSON.parse(c.arguments) as unknown])).toEqual(
          calls.map((c) => [c.id, c.name, JSON.parse(c.arguments) as unknown]),
        );
      }),
      { numRuns: 100 },
    );
  });
});
