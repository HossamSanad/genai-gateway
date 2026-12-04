import { afterEach, describe, expect, it } from 'vitest';
import type { ChatChunk, ChatRequest, ToolCallDelta } from '../../src/domain/index.js';
import { UpstreamError } from '../../src/errors.js';
import { ToolCallIndexer } from '../../src/providers/openai-compatible.js';
import {
  OpenAiCompatibleProvider,
  estimateCompletionTokens,
  estimatePromptTokens,
  type CallContext,
} from '../../src/providers/index.js';
import { ManualClock } from '../helpers/clock.js';
import { FakeUpstream, dataEvent, json, sse, sseThenDrop } from '../helpers/fake-upstream.js';
import { replayOllama, type OllamaFixture } from '../helpers/ollama-fixtures.js';

let upstream: FakeUpstream;

afterEach(async () => {
  await upstream.close();
});

function provider() {
  return new OpenAiCompatibleProvider(
    { id: 'oai', type: 'openai-compatible', baseUrl: `${upstream.url}/v1` },
    undefined,
    { fetch: globalThis.fetch, clock: new ManualClock() },
  );
}

const ctx = (): CallContext => ({ signal: new AbortController().signal, requestId: 'r1' });

async function collect(stream: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const chunks: ChatChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

async function failure(promise: Promise<unknown>): Promise<UpstreamError> {
  const error = await promise.catch((e: unknown) => e);
  if (!(error instanceof UpstreamError))
    throw new Error(`expected UpstreamError, got ${String(error)}`);
  return error;
}

const weather = {
  name: 'get_weather',
  description: 'Current weather',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  strict: true,
};

const toolRequest: ChatRequest = {
  model: 'gpt-4o-mini',
  messages: [
    { role: 'user', content: 'Weather in Berlin and Paris?' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call_1', name: 'get_weather', arguments: '{"city":"Berlin"}' }],
    },
    { role: 'tool', toolCallId: 'call_1', content: '{"temp":21}' },
    {
      role: 'assistant',
      content: 'Checking Paris too.',
      toolCalls: [{ id: 'call_2', name: 'get_weather', arguments: '{"city":"Paris"}' }],
    },
    { role: 'tool', toolCallId: 'call_2', content: '{"temp":19}' },
  ],
  tools: [weather],
  toolChoice: { name: 'get_weather' },
  parallelToolCalls: false,
};

/** A chunk in OpenAI's recorded shape. */
const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  dataEvent({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1733230000,
    model: 'gpt-4o-mini-2024-07-18',
    system_fingerprint: 'fp_1',
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
  });
const usageChunk = dataEvent({
  id: 'chatcmpl-1',
  object: 'chat.completion.chunk',
  choices: [],
  usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
});

const deltas = (chunks: readonly ChatChunk[]) =>
  chunks.filter((c): c is ToolCallDelta => c.type === 'tool_call_delta');

describe('openai-compatible request translation', () => {
  it('sends tools, tool_choice, parallel_tool_calls, assistant tool calls and tool results', async () => {
    upstream = await FakeUpstream.start(
      json(200, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    );
    await provider().chat(toolRequest, ctx());
    expect(upstream.requests[0]?.body).toMatchObject({
      messages: [
        { role: 'user', content: 'Weather in Berlin and Paris?' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"city":"Berlin"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '{"temp":21}' },
        {
          role: 'assistant',
          content: 'Checking Paris too.',
          tool_calls: [
            {
              id: 'call_2',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_2', content: '{"temp":19}' },
      ],
      tools: [{ type: 'function', function: weather }],
      tool_choice: { type: 'function', function: { name: 'get_weather' } },
      parallel_tool_calls: false,
    });
  });

  it('sends string tool choices as they are and omits absent fields', async () => {
    upstream = await FakeUpstream.start(
      json(200, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    );
    await provider().chat(
      {
        model: 'm',
        messages: [{ role: 'user', content: 'x' }],
        tools: [{ name: 'f' }],
        toolChoice: 'required',
      },
      ctx(),
    );
    await provider().chat({ model: 'm', messages: [{ role: 'user', content: 'x' }] }, ctx());
    const [withTools, plain] = upstream.requests.map((r) => r.body as Record<string, unknown>);
    expect(withTools).toMatchObject({
      tools: [{ type: 'function', function: { name: 'f' } }],
      tool_choice: 'required',
    });
    expect(withTools).not.toHaveProperty('parallel_tool_calls');
    expect(plain).not.toHaveProperty('tools');
    expect(plain).not.toHaveProperty('tool_choice');
  });
});

describe('openai-compatible non-streamed tool calls', () => {
  it('parses parallel tool calls with null content (recorded OpenAI shape)', async () => {
    upstream = await FakeUpstream.start(
      json(200, {
        id: 'chatcmpl-1',
        object: 'chat.completion',
        model: 'gpt-4o-mini-2024-07-18',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              refusal: null,
              tool_calls: [
                {
                  id: 'call_a',
                  type: 'function',
                  function: { name: 'get_weather', arguments: '{"city":"Berlin"}' },
                },
                {
                  id: 'call_b',
                  type: 'function',
                  function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
                },
              ],
            },
            logprobs: null,
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
      }),
    );
    expect(await provider().chat(toolRequest, ctx())).toEqual({
      content: '',
      toolCalls: [
        { id: 'call_a', name: 'get_weather', arguments: '{"city":"Berlin"}' },
        { id: 'call_b', name: 'get_weather', arguments: '{"city":"Paris"}' },
      ],
      finishReason: 'tool_calls',
      usage: { promptTokens: 80, completionTokens: 40, totalTokens: 120 },
    });
  });

  it('tolerates object arguments, missing ids and a stop reason with calls (Ollama), and estimates usage', async () => {
    upstream = await FakeUpstream.start(
      json(200, {
        choices: [
          {
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ function: { name: 'get_weather', arguments: { city: 'Berlin' } } }],
            },
            finish_reason: 'stop',
          },
        ],
      }),
    );
    const res = await provider().chat(toolRequest, ctx());
    expect(res).toMatchObject({
      content: '',
      finishReason: 'tool_calls',
      toolCalls: [{ name: 'get_weather', arguments: '{"city":"Berlin"}' }],
    });
    expect(res.toolCalls?.[0]?.id).toMatch(/^call_[0-9a-f]{24}$/);
    expect(res.usage.promptTokens).toBe(
      estimatePromptTokens(toolRequest.messages, toolRequest.tools),
    );
    expect(res.usage.completionTokens).toBe(estimateCompletionTokens(res));
  });

  it('passes malformed argument JSON through unchanged: the client decides', async () => {
    upstream = await FakeUpstream.start(
      json(200, {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ id: 'c', function: { name: 'f', arguments: '{"city": "Ber' } }],
            },
            finish_reason: 'length',
          },
        ],
      }),
    );
    expect(await provider().chat(toolRequest, ctx())).toMatchObject({
      finishReason: 'length',
      toolCalls: [{ id: 'c', name: 'f', arguments: '{"city": "Ber' }],
    });
  });

  it('rejects a tool call without a name as a server failure', async () => {
    upstream = await FakeUpstream.start(
      json(200, {
        choices: [{ message: { tool_calls: [{ id: 'c', function: { arguments: '{}' } }] } }],
      }),
    );
    expect((await failure(provider().chat(toolRequest, ctx()))).kind).toBe('server');
  });

  it('reports a tool_calls finish reason without calls as stop', async () => {
    upstream = await FakeUpstream.start(
      json(200, { choices: [{ message: { content: 'hm' }, finish_reason: 'tool_calls' }] }),
    );
    expect((await provider().chat(toolRequest, ctx())).finishReason).toBe('stop');
  });
});

describe('openai-compatible streamed tool calls', () => {
  it('parses OpenAI fragments: id and name first, then argument pieces, parallel calls', async () => {
    upstream = await FakeUpstream.start(
      sse([
        chunk({
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              index: 0,
              id: 'call_a',
              type: 'function',
              function: { name: 'get_weather', arguments: '' },
            },
          ],
          refusal: null,
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"ci' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: 'ty": "Berlin"}' } }] }),
        chunk({
          tool_calls: [
            {
              index: 1,
              id: 'call_b',
              type: 'function',
              function: { name: 'get_weather', arguments: '' },
            },
          ],
        }),
        chunk({ tool_calls: [{ index: 1, function: { arguments: '{"city": "Paris"}' } }] }),
        chunk({}, 'tool_calls'),
        usageChunk,
        dataEvent('[DONE]'),
      ]),
    );
    const chunks = await collect(provider().chatStream(toolRequest, ctx()));
    expect(chunks).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'call_a', name: 'get_weather', argumentsDelta: '' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '{"ci' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: 'ty": "Berlin"}' },
      { type: 'tool_call_delta', index: 1, id: 'call_b', name: 'get_weather', argumentsDelta: '' },
      { type: 'tool_call_delta', index: 1, argumentsDelta: '{"city": "Paris"}' },
      {
        type: 'done',
        finishReason: 'tool_calls',
        usage: { promptTokens: 80, completionTokens: 40, totalTokens: 120 },
      },
    ]);
  });

  it('streams text and a tool call in one response', async () => {
    upstream = await FakeUpstream.start(
      sse([
        chunk({ role: 'assistant', content: 'Let me check.' }),
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'call_a',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"city":"Berlin"}' },
            },
          ],
        }),
        chunk({}, 'tool_calls'),
        dataEvent('[DONE]'),
      ]),
    );
    const chunks = await collect(provider().chatStream(toolRequest, ctx()));
    expect(chunks.map((c) => c.type)).toEqual(['delta', 'tool_call_delta', 'done']);
    // Usage estimated from the text and the call when the upstream reports none.
    expect(chunks.at(-1)).toMatchObject({
      finishReason: 'tool_calls',
      usage: {
        completionTokens: estimateCompletionTokens({
          content: 'Let me check.',
          toolCalls: [{ id: 'call_a', name: 'get_weather', arguments: '{"city":"Berlin"}' }],
        }),
      },
    });
  });

  it('accepts Ollama fragments: whole calls without index, finish reason stop', async () => {
    upstream = await FakeUpstream.start(
      sse([
        dataEvent({
          id: 'chatcmpl-9',
          object: 'chat.completion.chunk',
          model: 'llama3.1',
          system_fingerprint: 'fp_ollama',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'call_x',
                    type: 'function',
                    function: { name: 'get_weather', arguments: '{"city":"Berlin"}' },
                  },
                  {
                    id: 'call_y',
                    type: 'function',
                    function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        }),
        chunk({ role: 'assistant', content: '' }, 'stop'),
        dataEvent('[DONE]'),
      ]),
    );
    const chunks = await collect(provider().chatStream(toolRequest, ctx()));
    expect(deltas(chunks)).toEqual([
      {
        type: 'tool_call_delta',
        index: 0,
        id: 'call_x',
        name: 'get_weather',
        argumentsDelta: '{"city":"Berlin"}',
      },
      {
        type: 'tool_call_delta',
        index: 1,
        id: 'call_y',
        name: 'get_weather',
        argumentsDelta: '{"city":"Paris"}',
      },
    ]);
    expect(chunks.at(-1)).toMatchObject({ type: 'done', finishReason: 'tool_calls' });
  });

  it('fails a stream cut off in the middle of a tool call instead of completing it', async () => {
    upstream = await FakeUpstream.start(
      sse([
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'call_a',
              type: 'function',
              function: { name: 'f', arguments: '{"ci' },
            },
          ],
        }),
      ]),
    );
    const seen: ChatChunk[] = [];
    const error = await failure(
      (async () => {
        for await (const c of provider().chatStream(toolRequest, ctx())) seen.push(c);
      })(),
    );
    expect(error.kind).toBe('server');
    expect(error.message).toContain('[DONE]');
    expect(seen).toHaveLength(1);
  });

  it('fails a connection lost in the middle of a tool call as network', async () => {
    upstream = await FakeUpstream.start(
      sseThenDrop([
        chunk({ tool_calls: [{ index: 0, id: 'c', function: { name: 'f', arguments: '{' } }] }),
      ]),
    );
    const error = await failure(collect(provider().chatStream(toolRequest, ctx())));
    expect(error.kind).toBe('network');
  });

  it('passes malformed argument fragments through unchanged', async () => {
    upstream = await FakeUpstream.start(
      sse([
        chunk({
          tool_calls: [{ index: 0, id: 'c', function: { name: 'f', arguments: '{"a": tru' } }],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: 'e,,}' } }] }),
        chunk({}, 'tool_calls'),
        dataEvent('[DONE]'),
      ]),
    );
    const args = deltas(await collect(provider().chatStream(toolRequest, ctx())))
      .map((d) => d.argumentsDelta)
      .join('');
    expect(args).toBe('{"a": true,,}');
  });
});

describe('ToolCallIndexer', () => {
  const next = (indexer: ToolCallIndexer, ...fragments: Parameters<ToolCallIndexer['next']>[0][]) =>
    fragments.map((f) => indexer.next(f));

  it('continues a call that repeats its id and name on every fragment (some vLLM builds)', () => {
    expect(
      next(
        new ToolCallIndexer('t'),
        { index: 0, id: 'a', function: { name: 'f', arguments: '{"x"' } },
        { index: 0, id: 'a', function: { name: 'f', arguments: ':1}' } },
      ),
    ).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'a', name: 'f', argumentsDelta: '{"x"' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: ':1}' },
    ]);
  });

  it('never puts two calls under one index, even when the upstream reuses one', () => {
    const out = next(
      new ToolCallIndexer('t'),
      { index: 0, id: 'a', function: { name: 'f', arguments: '{}' } },
      { index: 0, id: 'b', function: { name: 'g', arguments: '{}' } },
      { index: 5, function: { name: 'h', arguments: '{}' } },
      { index: 0, function: { arguments: ' ' } },
    );
    expect(out.map((d) => [d?.index, d?.id, d?.name])).toEqual([
      [0, 'a', 'f'],
      [1, 'b', 'g'],
      [2, expect.stringMatching(/^call_/), 'h'],
      [1, undefined, undefined],
    ]);
  });

  it('without index: a fragment with a new id or a name starts a call, a bare one continues the latest', () => {
    const out = next(
      new ToolCallIndexer('t'),
      { function: { name: 'f', arguments: '{"a"' } },
      { function: { arguments: ':1}' } },
      { id: '', function: { name: 'g', arguments: '' } },
      { id: null, function: { name: null, arguments: null } },
    );
    expect(out).toEqual([
      {
        type: 'tool_call_delta',
        index: 0,
        id: expect.stringMatching(/^call_/) as string,
        name: 'f',
        argumentsDelta: '{"a"',
      },
      { type: 'tool_call_delta', index: 0, argumentsDelta: ':1}' },
      {
        type: 'tool_call_delta',
        index: 1,
        id: expect.stringMatching(/^call_/) as string,
        name: 'g',
        argumentsDelta: '',
      },
      undefined,
    ]);
  });

  it('rejects a fragment that starts a call without a name, or continues nothing', () => {
    expect(() =>
      new ToolCallIndexer('t').next({ index: 0, id: 'a', function: { arguments: '{}' } }),
    ).toThrow(UpstreamError);
    expect(() => new ToolCallIndexer('t').next({ function: { arguments: '{}' } })).toThrow(
      /without a name/,
    );
  });
});

describe('tool_choice against a server that ignores it (recorded Ollama 0.40.19)', () => {
  const orderTools = [
    {
      name: 'lookup_order',
      description: 'Finds the orders placed with an e-mail address.',
      parameters: {
        type: 'object',
        properties: { email: { type: 'string' } },
        required: ['email'],
      },
    },
    { name: 'get_time', description: 'Returns the current time in UTC.' },
  ];
  const ask = (extra: Partial<ChatRequest>): ChatRequest => ({
    model: 'qwen2.5:1.5b',
    messages: [{ role: 'user', content: 'Where is my order, and what time is it?' }],
    tools: orderTools,
    ...extra,
  });
  const emulating = () =>
    new OpenAiCompatibleProvider(
      {
        id: 'ollama',
        type: 'openai-compatible',
        baseUrl: `${upstream.url}/v1`,
        toolChoice: 'emulated',
      },
      undefined,
      { fetch: globalThis.fetch, clock: new ManualClock() },
    );
  const sent = (i = 0) => upstream.requests[i]?.body as Record<string, unknown>;
  const toolNames = (body: Record<string, unknown>) =>
    (body.tools as { function: { name: string } }[] | undefined)?.map((t) => t.function.name);

  it.each<[string, Partial<ChatRequest>, OllamaFixture, string[]]>([
    ['none', { toolChoice: 'none' }, 'tool-choice-none', ['lookup_order']],
    [
      'a named function',
      { toolChoice: { name: 'get_time' } },
      'tool-choice-named',
      ['lookup_order'],
    ],
    [
      'parallel_tool_calls: false',
      { parallelToolCalls: false },
      'parallel-calls',
      ['lookup_order', 'get_time'],
    ],
  ])('natively, %s is passed on, and Ollama ignores it', async (_name, extra, fixture, called) => {
    upstream = await FakeUpstream.start(replayOllama(fixture));
    const response = await provider().chat(ask(extra), ctx());
    expect(response.toolCalls?.map((c) => c.name)).toEqual(called);
  });

  it('emulated: none sends no tools, so no call can come back', async () => {
    upstream = await FakeUpstream.start(replayOllama('tool-choice-required'));
    const response = await emulating().chat(
      ask({ toolChoice: 'none', parallelToolCalls: false }),
      ctx(),
    );
    expect(sent()).not.toHaveProperty('tools');
    expect(sent()).not.toHaveProperty('tool_choice');
    expect(sent()).not.toHaveProperty('parallel_tool_calls');
    expect(response).toMatchObject({ content: '4', finishReason: 'stop' });
  });

  it('emulated: a named function sends only that tool, and no tool_choice', async () => {
    upstream = await FakeUpstream.start(replayOllama('tool-choice-required'));
    await emulating().chat(ask({ toolChoice: { name: 'get_time' } }), ctx());
    expect(toolNames(sent())).toEqual(['get_time']);
    expect(sent()).not.toHaveProperty('tool_choice');
  });

  it('emulated: auto and required send every tool, and no tool_choice', async () => {
    upstream = await FakeUpstream.start(replayOllama('tool-choice-required'));
    const response = await emulating().chat(ask({ toolChoice: 'required' }), ctx());
    await emulating().chat(ask({ toolChoice: 'auto' }), ctx());
    for (const i of [0, 1]) {
      expect(toolNames(sent(i))).toEqual(['lookup_order', 'get_time']);
      expect(sent(i)).not.toHaveProperty('tool_choice');
    }
    // `required` cannot be enforced: the model answered in text.
    expect(response).toMatchObject({ content: '4', finishReason: 'stop' });
  });

  it('emulated: parallel_tool_calls false keeps the first call of a response', async () => {
    upstream = await FakeUpstream.start(replayOllama('parallel-calls'));
    const response = await emulating().chat(ask({ parallelToolCalls: false }), ctx());
    expect(sent()).not.toHaveProperty('parallel_tool_calls');
    expect(response.toolCalls?.map((c) => c.name)).toEqual(['lookup_order']);
    expect(response.finishReason).toBe('tool_calls');
    // Usage is what Ollama reports: the dropped call was generated, so it is charged.
    expect(response.usage).toMatchObject({ promptTokens: 236, completionTokens: 47 });
  });

  it('emulated: parallel_tool_calls false keeps the first call of a stream', async () => {
    upstream = await FakeUpstream.start(replayOllama('tool-call-stream'));
    const chunks = await collect(emulating().chatStream(ask({ parallelToolCalls: false }), ctx()));
    expect(deltas(chunks).map((d) => [d.index, d.name])).toEqual([[0, 'lookup_order']]);
    expect(chunks.at(-1)).toMatchObject({ type: 'done', finishReason: 'tool_calls' });
  });

  it('emulated: with parallel calls allowed, both calls of the stream pass', async () => {
    upstream = await FakeUpstream.start(replayOllama('tool-call-stream'));
    const chunks = await collect(emulating().chatStream(ask({}), ctx()));
    expect(deltas(chunks).map((d) => [d.index, d.name])).toEqual([
      [0, 'lookup_order'],
      [1, 'get_time'],
    ]);
  });
});
