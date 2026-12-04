import { describe, expect, it } from 'vitest';
import { parseConfig, type MockProviderConfig } from '../../src/config/index.js';
import type { ChatChunk, ChatRequest, ToolDefinition } from '../../src/domain/index.js';
import { UpstreamError } from '../../src/errors.js';
import { mockArguments, MOCK_ARGUMENT_FRAGMENT } from '../../src/providers/mock.js';
import {
  MockProvider,
  estimateCompletionTokens,
  estimatePromptTokens,
} from '../../src/providers/index.js';
import { ManualClock } from '../helpers/clock.js';
import { rawTestConfig } from '../helpers/fixtures.js';

function provider(overrides: Partial<MockProviderConfig> = {}): MockProvider {
  const raw = rawTestConfig();
  raw.providers = [{ id: 'mock', type: 'mock', ...overrides }];
  raw.models = [{ alias: 'default', targets: [{ provider: 'mock', model: 'm' }] }];
  (raw.tenants as { allowedModels: string[] }[]).forEach((t) => (t.allowedModels = ['default']));
  const config = parseConfig(raw, {}).providers[0];
  if (config?.type !== 'mock') throw new Error('expected mock');
  return new MockProvider(config, { clock: new ManualClock(), random: () => 0.5 });
}

const ctx = () => ({ signal: new AbortController().signal, requestId: 'r1' });

async function collect(stream: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const chunks: ChatChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

const lookup: ToolDefinition = {
  name: 'lookup_order',
  description: 'Finds orders by e-mail',
  parameters: {
    type: 'object',
    properties: {
      email: { type: 'string' },
      limit: { type: 'integer' },
      status: { type: 'string', enum: ['open', 'closed'] },
      verbose: { type: 'boolean' },
      tags: { type: 'array' },
    },
    required: ['email', 'status'],
  },
};
const clock: ToolDefinition = { name: 'get_time' };

function request(content: string, extra: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: 'mock-1',
    messages: [{ role: 'user', content }],
    tools: [lookup, clock],
    ...extra,
  };
}

describe('MockProvider tool calling', () => {
  it('calls each tool named by a call:<name> marker, with arguments from the prompt', async () => {
    const req = request('Check call:get_time and call:lookup_order email=jane@example.com limit=3');
    const res = await provider().chat(req, ctx());
    expect(res.finishReason).toBe('tool_calls');
    expect(res.content).toBe('');
    expect(res.toolCalls?.map((c) => [c.name, JSON.parse(c.arguments) as unknown])).toEqual([
      ['get_time', {}],
      ['lookup_order', { email: 'jane@example.com', limit: 3, status: 'open' }],
    ]);
    const [first, second] = res.toolCalls ?? [];
    expect(first?.id).toMatch(/^call_[0-9a-f]{12}_0$/);
    expect(second?.id).toBe(first?.id.replace(/_0$/, '_1'));
    expect(res.usage).toEqual({
      promptTokens: estimatePromptTokens(req.messages, req.tools),
      completionTokens: estimateCompletionTokens(res),
      totalTokens: estimatePromptTokens(req.messages, req.tools) + estimateCompletionTokens(res),
    });
  });

  it('is deterministic, and ids change with the conversation', async () => {
    const a = await provider().chat(request('call:get_time'), ctx());
    const b = await provider().chat(request('call:get_time'), ctx());
    const c = await provider().chat(request('call:get_time now'), ctx());
    expect(a).toEqual(b);
    expect(c.toolCalls?.[0]?.id).not.toBe(a.toolCalls?.[0]?.id);
  });

  it('follows tool_choice: none, required, and a named function', async () => {
    const none = await provider().chat(request('call:get_time', { toolChoice: 'none' }), ctx());
    expect(none.toolCalls).toBeUndefined();
    expect(none.content).toContain('You said: call:get_time');

    const required = await provider().chat(request('no marker', { toolChoice: 'required' }), ctx());
    expect(required.toolCalls?.map((c) => c.name)).toEqual(['lookup_order']);

    const named = await provider().chat(
      request('call:lookup_order', { toolChoice: { name: 'get_time' } }),
      ctx(),
    );
    expect(named.toolCalls?.map((c) => c.name)).toEqual(['get_time']);

    const auto = await provider().chat(request('call:unknown_tool please'), ctx());
    expect(auto.toolCalls).toBeUndefined();
  });

  it('keeps one call when parallel tool calls are off', async () => {
    const res = await provider().chat(
      request('call:get_time call:lookup_order', { parallelToolCalls: false }),
      ctx(),
    );
    expect(res.toolCalls?.map((c) => c.name)).toEqual(['get_time']);
  });

  it('answers a tool result in text, quoting the trailing results', async () => {
    const res = await provider().chat(
      {
        model: 'mock-1',
        messages: [
          { role: 'user', content: 'call:get_time call:lookup_order' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 'a', name: 'get_time', arguments: '{}' },
              { id: 'b', name: 'lookup_order', arguments: '{}' },
            ],
          },
          { role: 'tool', toolCallId: 'a', content: '12:00' },
          { role: 'tool', toolCallId: 'b', content: '{"orders":2}' },
        ],
        tools: [lookup, clock],
        toolChoice: 'required',
      },
      ctx(),
    );
    expect(res).toMatchObject({
      content:
        'This is a deterministic mock response from mock-1. Tool results: 12:00 | {"orders":2}',
      finishReason: 'stop',
    });
    expect(res.toolCalls).toBeUndefined();
  });

  it('streams the id and name first, then the arguments in fragments, then tool_calls', async () => {
    const req = request('call:lookup_order email="jane doe@example.com"');
    const whole = await provider().chat(req, ctx());
    const chunks = await collect(provider().chatStream(req, ctx()));
    const args = whole.toolCalls?.[0]?.arguments ?? '';
    expect(chunks[0]).toEqual({
      type: 'tool_call_delta',
      index: 0,
      id: whole.toolCalls?.[0]?.id,
      name: 'lookup_order',
      argumentsDelta: '',
    });
    const fragments = chunks.slice(1, -1);
    expect(fragments.length).toBe(Math.ceil(args.length / MOCK_ARGUMENT_FRAGMENT));
    expect(
      fragments.map((c) => (c.type === 'tool_call_delta' ? c.argumentsDelta : '')).join(''),
    ).toBe(args);
    expect(JSON.parse(args)).toMatchObject({ email: 'jane doe@example.com' });
    expect(chunks.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls', usage: whole.usage });
  });

  it('keeps failure injection mid-stream for tool calls', async () => {
    const chunks: ChatChunk[] = [];
    const error = await (async () => {
      for await (const chunk of provider({ streamFailAfterChunks: 2 }).chatStream(
        request('call:get_time call:lookup_order'),
        ctx(),
      )) {
        chunks.push(chunk);
      }
    })().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(chunks).toHaveLength(2);
  });
});

describe('mockArguments', () => {
  it('converts typed values, reads quoted strings and defaults required properties', () => {
    expect(
      JSON.parse(
        mockArguments(lookup, 'email="a \\"b\\"" limit=x verbose=true tags=1 status=closed'),
      ),
    ).toEqual({ email: 'a "b"', limit: 'x', verbose: true, tags: '1', status: 'closed' });
  });

  it('uses every property as required when the schema lists none, with defaults by type', () => {
    const tool: ToolDefinition = {
      name: 't',
      parameters: {
        type: 'object',
        properties: {
          s: { type: 'string' },
          n: { type: 'number' },
          b: { type: 'boolean' },
          a: { type: 'array' },
          o: { type: 'object' },
          x: {},
          bad: 'not a schema',
        },
      },
    };
    expect(JSON.parse(mockArguments(tool, ''))).toEqual({
      s: '',
      n: 0,
      b: false,
      a: [],
      o: {},
      x: null,
      bad: null,
    });
    expect(mockArguments({ name: 'none' }, 'anything')).toBe('{}');
    expect(
      mockArguments({ name: 'q', parameters: { properties: { v: {} } } }, 'v="unterminated'),
    ).toBe('{"v":"\\"unterminated"}');
  });

  it('does not take a value from a longer parameter name', () => {
    const tool: ToolDefinition = {
      name: 't',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: [] },
    };
    expect(mockArguments(tool, 'order_id=7')).toBe('{}');
    expect(mockArguments(tool, 'order-id=7 id=8')).toBe('{"id":"8"}');
  });
});
