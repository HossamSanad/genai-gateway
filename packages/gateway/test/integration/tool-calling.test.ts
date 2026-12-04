import { afterEach, describe, expect, it } from 'vitest';
import type { ChatChunk, ChatRequest, ChatResponse } from '../../src/domain/index.js';
import type { ErrorEnvelope } from '../../src/errors.js';
import type { QuotaStore } from '../../src/limits/index.js';
import {
  createProviderRegistry,
  ProviderRegistry,
  estimateCompletionTokens,
  estimatePromptTokens,
  type CallContext,
  type Provider,
} from '../../src/providers/index.js';
import { MAX_TOOLS } from '../../src/routes/openai-format.js';
import { ModelRouter } from '../../src/routing/index.js';
import {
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

/** Records what the provider receives, and every chunk it streams. */
class RecordingProvider implements Provider {
  readonly requests: ChatRequest[] = [];
  readonly streamed: ChatChunk[] = [];
  readonly id: string;

  constructor(private readonly inner: Provider) {
    this.id = inner.id;
  }

  chat(req: ChatRequest, ctx: CallContext): Promise<ChatResponse> {
    this.requests.push(req);
    return this.inner.chat(req, ctx);
  }

  async *chatStream(req: ChatRequest, ctx: CallContext): AsyncIterable<ChatChunk> {
    this.requests.push(req);
    for await (const chunk of this.inner.chatStream(req, ctx)) {
      this.streamed.push(chunk);
      yield chunk;
    }
  }
}

function config() {
  const raw = rawTestConfig();
  raw.server = { port: 0, bodyLimitBytes: 65_536 };
  raw.contentFilter = {
    rules: [{ id: 'no-rm', pattern: 'rm -rf', action: 'block', applyTo: 'both' }],
  };
  return testConfig(raw);
}

/** A gateway whose `mock` provider records its traffic; the other providers are as configured. */
function start(): RecordingProvider {
  const cfg = config();
  let recording: RecordingProvider | undefined;
  gateway = createTestGateway(cfg, (deps) => {
    const configured = createProviderRegistry(cfg.providers, {
      env: {},
      clock: deps.clock,
      random: () => 0,
      fetch: globalThis.fetch,
    });
    const providers = configured.ids().flatMap((id) => {
      const provider = configured.get(id);
      if (!provider) return [];
      if (id !== 'mock') return [provider];
      recording = new RecordingProvider(provider);
      return [recording];
    });
    return {
      ...deps,
      router: new ModelRouter({
        models: cfg.models,
        providers: new ProviderRegistry(providers),
        resilience: cfg.resilience,
        clock: deps.clock,
        random: () => 0,
        metrics: deps.metrics,
        tracer: deps.tracer,
      }),
    };
  });
  if (!recording) throw new Error('no mock provider configured');
  return recording;
}

function chat(body: unknown) {
  return gateway.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', ...auth() },
    payload: JSON.stringify(body),
  });
}

const lookup = {
  type: 'function',
  function: {
    name: 'lookup_order',
    description: 'Finds the orders placed with an e-mail address',
    parameters: {
      type: 'object',
      properties: { email: { type: 'string' } },
      required: ['email'],
    },
  },
};
const clock = { type: 'function', function: { name: 'get_time' } };
const tools = [lookup, clock];
const user = (content: string) => ({ role: 'user', content });

interface Completion {
  choices: {
    message: {
      content: string | null;
      tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[];
    };
    finish_reason: string;
  }[];
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

interface StreamChunk {
  choices: {
    delta: {
      role?: string;
      content?: string;
      tool_calls?: {
        index: number;
        id?: string;
        type?: string;
        function: { name?: string; arguments: string };
      }[];
    };
    finish_reason: string | null;
  }[];
  usage?: Completion['usage'];
}

function streamed(body: string) {
  const events = parseSse(body);
  const chunks = events
    .filter((e) => e !== '[DONE]')
    .map((e) => JSON.parse(e) as StreamChunk & { error?: unknown });
  const calls = new Map<number, { id?: string; name?: string; arguments: string }>();
  let text = '';
  for (const chunk of chunks) {
    const delta = chunk.choices[0]?.delta;
    text += delta?.content ?? '';
    for (const fragment of delta?.tool_calls ?? []) {
      const call = calls.get(fragment.index) ?? { arguments: '' };
      if (fragment.id) call.id = fragment.id;
      if (fragment.function.name) call.name = fragment.function.name;
      call.arguments += fragment.function.arguments;
      calls.set(fragment.index, call);
    }
  }
  return { events, chunks, calls, text };
}

describe('validation of tool requests', () => {
  const call = (id: string, args = '{}') => ({
    id,
    type: 'function',
    function: { name: 'get_time', arguments: args },
  });
  const assistant = (...calls: unknown[]) => ({
    role: 'assistant',
    content: null,
    tool_calls: calls,
  });
  const toolMessage = (id: string) => ({ role: 'tool', tool_call_id: id, content: 'r' });

  it.each([
    [
      'a tool name with a space',
      { tools: [{ type: 'function', function: { name: 'get time' } }] },
      'tools[0].function.name: must be 1 to 64 characters, each a-z, A-Z, 0-9, _ or -',
    ],
    [
      'a tool name over 64 characters',
      { tools: [{ type: 'function', function: { name: 'x'.repeat(65) } }] },
      'tools[0].function.name: must be 1 to 64 characters',
    ],
    [
      'duplicate tool names',
      { tools: [clock, clock] },
      'tools[1].function.name: duplicates the name of an earlier tool',
    ],
    [
      'too many tools',
      {
        tools: Array.from({ length: MAX_TOOLS + 1 }, (_, i) => ({
          type: 'function',
          function: { name: `t${i}` },
        })),
      },
      `tools: must not define more than ${MAX_TOOLS} tools`,
    ],
    ['an empty tool list', { tools: [] }, 'tools:'],
    [
      'parameters that are not an object schema',
      { tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'string' } } }] },
      'tools[0].function.parameters: must be a JSON Schema of type "object"',
    ],
    [
      'an unknown key in a tool',
      { tools: [{ type: 'function', function: { name: 'f' }, extra: 1 }] },
      'tools[0]: Unrecognized key: "extra"',
    ],
    [
      'tool_choice naming a function not in tools',
      { tools, tool_choice: { type: 'function', function: { name: 'nope' } } },
      'tool_choice.function.name: is not the name of a tool in "tools"',
    ],
    ['an unknown tool_choice', { tools, tool_choice: 'any' }, 'tool_choice: must be "auto"'],
    ['tool_choice without tools', { tool_choice: 'auto' }, 'tool_choice: requires "tools"'],
    [
      'parallel_tool_calls without tools',
      { parallel_tool_calls: false },
      'parallel_tool_calls: requires "tools"',
    ],
  ])('rejects %s', async (_name, extra, message) => {
    start();
    const res = await chat({ model: 'default', messages: [user('hi')], ...extra });
    expect(res.statusCode).toBe(400);
    const body = res.json<ErrorEnvelope>();
    expect(body.error.code).toBe('validation_failed');
    expect(body.error.message).toContain(message);
  });

  it.each([
    [
      'a tool message answering no call',
      [user('hi'), toolMessage('call_1')],
      'messages[1].tool_call_id: does not match a tool call of the preceding assistant message',
    ],
    [
      'a tool message answering a call of an earlier turn',
      [user('hi'), assistant(call('a')), toolMessage('a'), user('more'), toolMessage('a')],
      'messages[4].tool_call_id: does not match a tool call',
    ],
    [
      'a call answered twice',
      [user('hi'), assistant(call('a')), toolMessage('a'), toolMessage('a')],
      'messages[3].tool_call_id: answers a tool call that an earlier tool message already answered',
    ],
    [
      'a call left unanswered',
      [user('hi'), assistant(call('a'), call('b')), toolMessage('a'), user('go on')],
      'messages[1].tool_calls[1].id: no tool message answers this tool call',
    ],
    [
      'a conversation ending in unanswered calls',
      [user('hi'), assistant(call('a'))],
      'messages[1].tool_calls[0].id: no tool message answers this tool call',
    ],
    [
      'duplicate call ids in one message',
      [user('hi'), assistant(call('a'), call('a')), toolMessage('a')],
      'messages[1].tool_calls[1].id: duplicates the id of another tool call in this message',
    ],
    [
      'an assistant message with neither content nor tool_calls',
      [user('hi'), { role: 'assistant', content: null }, user('x')],
      'messages[1]: an assistant message needs content or tool_calls',
    ],
    [
      'an assistant message with an empty tool_calls list',
      [user('hi'), { role: 'assistant', content: 'x', tool_calls: [] }],
      'messages[1].tool_calls:',
    ],
    [
      'arguments that are not JSON',
      [user('hi'), assistant(call('a', '{"x":')), toolMessage('a')],
      'messages[1].tool_calls[0].function.arguments: must be a JSON object encoded as a string',
    ],
    [
      'arguments that are a JSON array',
      [user('hi'), assistant(call('a', '[1]')), toolMessage('a')],
      'messages[1].tool_calls[0].function.arguments: must be a JSON object',
    ],
    [
      'a tool message without tool_call_id',
      [user('hi'), { role: 'tool', content: 'x' }],
      'messages[1].tool_call_id:',
    ],
    [
      'an unknown role',
      [{ role: 'developer', content: 'x' }],
      'messages[0].role: role must be "system", "user", "assistant" or "tool"',
    ],
  ])('rejects %s', async (_name, messages, message) => {
    start();
    const res = await chat({ model: 'default', messages, tools });
    expect(res.statusCode).toBe(400);
    const body = res.json<ErrorEnvelope>();
    expect(body.error.code).toBe('validation_failed');
    expect(body.error.message).toContain(message);
  });

  it('never echoes client values in validation messages', async () => {
    start();
    const res = await chat({
      model: 'default',
      messages: [user('hi'), toolMessage('secret-id-value')],
      tools: [{ type: 'function', function: { name: 'secret name' } }],
    });
    expect(res.json<ErrorEnvelope>().error.message).not.toMatch(/secret/);
  });

  it('accepts a valid conversation with parallel calls answered in any order', async () => {
    start();
    const res = await chat({
      model: 'default',
      messages: [
        user('hi'),
        { role: 'assistant', tool_calls: [call('a'), call('b')] },
        toolMessage('b'),
        toolMessage('a'),
        { role: 'assistant', content: 'done' },
        user('thanks'),
      ],
      tools,
      tool_choice: 'auto',
      parallel_tool_calls: true,
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('tool calls through the gateway', () => {
  it('returns tool calls with null content and finish_reason tool_calls', async () => {
    const provider = start();
    const res = await chat({
      model: 'default',
      messages: [user('Where are my orders? call:lookup_order email=a@b.co call:get_time')],
      tools,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<Completion>();
    const message = body.choices[0]?.message;
    expect(message?.content).toBeNull();
    expect(body.choices[0]?.finish_reason).toBe('tool_calls');
    expect(message?.tool_calls?.map((c) => [c.type, c.function.name])).toEqual([
      ['function', 'lookup_order'],
      ['function', 'get_time'],
    ]);
    expect(JSON.parse(message?.tool_calls?.[0]?.function.arguments ?? '')).toEqual({
      email: 'a@b.co',
    });
    const sent = provider.requests[0];
    expect(sent?.tools?.map((t) => t.name)).toEqual(['lookup_order', 'get_time']);
    expect(
      await metricValue(gateway.metrics, 'gateway_tool_calls_total', {
        model: 'default',
        provider: 'mock',
      }),
    ).toBe(2);
    const access = gateway.logs.find((l) => l.msg === 'request completed');
    expect(access?.toolCalls).toBe(2);
  });

  it('streams OpenAI-shaped tool-call fragments: id, type and name first, then arguments', async () => {
    const provider = start();
    const res = await chat({
      model: 'default',
      stream: true,
      messages: [user('call:lookup_order email=a@b.co')],
      tools,
    });
    expect(res.statusCode).toBe(200);
    const { events, chunks, calls } = streamed(res.body);
    expect(events.at(-1)).toBe('[DONE]');
    expect(chunks[0]?.choices[0]?.delta).toEqual({
      role: 'assistant',
      tool_calls: [
        {
          index: 0,
          id: calls.get(0)?.id,
          type: 'function',
          function: { name: 'lookup_order', arguments: '' },
        },
      ],
    });
    const continuations = chunks.slice(1, -1).map((c) => c.choices[0]?.delta);
    expect(continuations.length).toBeGreaterThan(0);
    for (const delta of continuations) {
      expect(delta).toEqual({
        tool_calls: [{ index: 0, function: { arguments: expect.any(String) as string } }],
      });
    }
    expect(calls.get(0)?.arguments).toBe('{"email":"a@b.co"}');
    const last = chunks.at(-1);
    expect(last?.choices[0]?.finish_reason).toBe('tool_calls');
    // Charged what the provider generated: the arguments as masked, not as restored.
    const generated = provider.streamed
      .map((c) => (c.type === 'tool_call_delta' ? c.argumentsDelta : ''))
      .join('');
    expect(generated).toMatch(/^\{"email":"<EMAIL_1_[0-9a-f]{8}>"\}$/);
    expect(last?.usage?.completion_tokens).toBe(
      estimateCompletionTokens({
        content: '',
        toolCalls: [{ id: '', name: 'lookup_order', arguments: generated }],
      }),
    );
    expect(
      await metricValue(gateway.metrics, 'gateway_tool_calls_total', { model: 'default' }),
    ).toBe(1);
  });

  it('completes a round trip: call, tool result, final answer', async () => {
    start();
    const first = await chat({
      model: 'default',
      messages: [user('call:get_time')],
      tools,
    });
    const assistantMessage = first.json<Completion>().choices[0]?.message;
    const id = assistantMessage?.tool_calls?.[0]?.id ?? '';
    const second = await chat({
      model: 'default',
      messages: [
        user('call:get_time'),
        { role: 'assistant', ...assistantMessage },
        { role: 'tool', tool_call_id: id, content: '12:00 UTC' },
      ],
      tools,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json<Completion>().choices[0]).toMatchObject({
      message: {
        content: 'This is a deterministic mock response from mock-1. Tool results: 12:00 UTC',
      },
      finish_reason: 'stop',
    });
  });

  it('accepts tools with a template', async () => {
    start();
    const res = await chat({
      model: 'default',
      template: { id: 'summarize', variables: { text: 'no marker here' } },
      tools,
      tool_choice: 'required',
    });
    expect(res.json<Completion>().choices[0]?.message.tool_calls?.[0]?.function.name).toBe(
      'lookup_order',
    );
  });

  it.each([false, true])(
    'falls back before the first byte when the first target fails a tool request (stream: %s)',
    async (stream) => {
      start();
      const res = await chat({
        model: 'fallback',
        stream,
        messages: [user('call:get_time')],
        tools,
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-gateway-provider']).toBe('mock');
      expect(Number(res.headers['x-gateway-attempts'])).toBeGreaterThan(1);
      const name = stream
        ? streamed(res.body).calls.get(0)?.name
        : res.json<Completion>().choices[0]?.message.tool_calls?.[0]?.function.name;
      expect(name).toBe('get_time');
    },
  );
});

describe('masking through tool arguments and results', () => {
  const EMAIL = 'jane.doe@example.com';

  it.each([false, true])(
    'the provider sees placeholders, the client gets real values in arguments (stream: %s)',
    async (stream) => {
      const provider = start();
      const res = await chat({
        model: 'default',
        stream,
        messages: [user(`call:lookup_order email=${EMAIL} please`)],
        tools,
      });
      const sentPrompt = provider.requests[0]?.messages[0]?.content ?? '';
      expect(sentPrompt).not.toContain(EMAIL);
      expect(sentPrompt).toMatch(/email=<EMAIL_1_[0-9a-f]{8}>/);
      const args = stream
        ? streamed(res.body).calls.get(0)?.arguments
        : res.json<Completion>().choices[0]?.message.tool_calls?.[0]?.function.arguments;
      expect(JSON.parse(args ?? '')).toEqual({ email: EMAIL });
      // What the provider generated carried the placeholder, split across fragments when streamed.
      if (stream) {
        const generated = provider.streamed
          .map((c) => (c.type === 'tool_call_delta' ? c.argumentsDelta : ''))
          .join('');
        expect(generated).toMatch(/<EMAIL_1_[0-9a-f]{8}>/);
      }
    },
  );

  it('masks tool results and earlier arguments on the way in, and restores the answer', async () => {
    const provider = start();
    const res = await chat({
      model: 'default',
      messages: [
        user('call:lookup_order'),
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'c1',
              type: 'function',
              function: { name: 'lookup_order', arguments: JSON.stringify({ email: EMAIL }) },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ owner: EMAIL, orders: 2 }) },
      ],
      tools,
    });
    const sent = provider.requests[0]?.messages ?? [];
    expect(JSON.stringify(sent)).not.toContain(EMAIL);
    const placeholder = /<EMAIL_1_[0-9a-f]{8}>/;
    const assistant = sent[1];
    expect(assistant?.role === 'assistant' && assistant.toolCalls?.[0]?.arguments).toMatch(
      placeholder,
    );
    expect(sent[2]?.content).toMatch(placeholder);
    expect(res.json<Completion>().choices[0]?.message.content).toBe(
      `This is a deterministic mock response from mock-1. Tool results: {"owner":"${EMAIL}","orders":2}`,
    );
  });
});

describe('content filter on tool traffic', () => {
  it('rejects a tool result that matches an input rule before calling the provider', async () => {
    const provider = start();
    const res = await chat({
      model: 'default',
      messages: [
        user('x'),
        {
          role: 'assistant',
          tool_calls: [
            { id: 'c', type: 'function', function: { name: 'get_time', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'c', content: '{"run":"rm \\u002drf /"}' },
      ],
      tools,
    });
    expect(res.json<ErrorEnvelope>().error.code).toBe('content_filtered');
    expect(provider.requests).toHaveLength(0);
  });

  it('rejects generated arguments that match an output rule (non-streaming)', async () => {
    start();
    const res = await chat({
      model: 'default',
      // The prompt escapes the dash, so the input passes; the generated arguments do not.
      messages: [user('call:lookup_order email="rm \\u002drf"')],
      tools,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorEnvelope>().error.code).toBe('content_filtered');
    expect(res.body).not.toContain('rm -rf');
  });

  it('ends a stream with content_filter and leaves the cut call visibly incomplete', async () => {
    const provider = start();
    const res = await chat({
      model: 'default',
      stream: true,
      messages: [user('call:lookup_order email="please rm \\u002drf all of it"')],
      tools,
    });
    expect(res.statusCode).toBe(200);
    const { events, chunks, calls } = streamed(res.body);
    expect(chunks.at(-1)?.choices[0]?.finish_reason).toBe('content_filter');
    expect(events.at(-1)).toBe('[DONE]');
    expect(res.body).not.toContain('rm -rf');
    const args = calls.get(0)?.arguments ?? '';
    expect(() => JSON.parse(args) as unknown).toThrow();
    // Charged for everything the upstream generated up to the block.
    const generated = provider.streamed.flatMap((c) =>
      c.type === 'tool_call_delta' ? [c.argumentsDelta] : [],
    );
    const sent = provider.requests[0];
    expect(chunks.at(-1)?.usage?.prompt_tokens).toBe(
      estimatePromptTokens(sent?.messages ?? [], sent?.tools),
    );
    expect(chunks.at(-1)?.usage?.completion_tokens).toBe(
      estimateCompletionTokens({
        content: '',
        toolCalls: [{ id: '', name: 'lookup_order', arguments: generated.join('') }],
      }),
    );
  });
});

describe('quota with tools', () => {
  it('reserves tool definitions and history and settles the charged usage', async () => {
    const reservations: number[] = [];
    const settlements: number[] = [];
    const cfg = config();
    gateway = createTestGateway(cfg, (deps) => {
      const inner = deps.quotaStore;
      const quotaStore: QuotaStore = {
        check: (tenant, limit) => inner.check(tenant, limit),
        reserve: (tenant, limit, estimate) => {
          reservations.push(estimate);
          return inner.reserve(tenant, limit, estimate);
        },
        settle: (reservation, actual) => {
          settlements.push(actual);
          return inner.settle(reservation, actual);
        },
      };
      return { ...deps, quotaStore };
    });
    const messages = [user('call:get_time')];
    const plain = await chat({ model: 'default', messages, max_tokens: 50 });
    const withTools = await chat({ model: 'default', messages, tools, max_tokens: 50 });
    expect(plain.statusCode).toBe(200);
    const toolTokens = estimatePromptTokens(
      [],
      [
        {
          name: 'lookup_order',
          description: lookup.function.description,
          parameters: lookup.function.parameters,
        },
        { name: 'get_time' },
      ],
    );
    expect((reservations[1] ?? 0) - (reservations[0] ?? 0)).toBe(toolTokens);
    const usage = withTools.json<Completion>().usage;
    expect(settlements[1]).toBe(usage.total_tokens);
    expect(usage.prompt_tokens).toBe(
      estimatePromptTokens([{ role: 'user', content: 'call:get_time' }]) + toolTokens,
    );
  });
});
