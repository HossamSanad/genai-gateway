/**
 * Contract tests for tool calling: the SDK against the real gateway, listening on loopback, with
 * the deterministic mock provider behind a recorder that keeps what the provider received.
 */
import type {
  ChatChunk,
  ChatRequest,
  ChatResponse,
} from '@genai-gateway/server/src/domain/index.js';
import {
  MockProvider,
  type CallContext,
  type Provider,
} from '@genai-gateway/server/src/providers/index.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GatewayApiError,
  GatewayClient,
  parseToolArguments,
  type ChatMessage,
  type Tool,
} from '../../src/index.js';
import { ManualClock } from '../helpers/clock.js';
import { DEMO_KEY, startGateway, type RunningGateway } from '../helpers/gateway.js';

/** The mock provider, recording every request and every chunk it produces. */
class RecordingProvider implements Provider {
  readonly id = 'mock';
  readonly requests: ChatRequest[] = [];
  readonly generated: string[] = [];
  private readonly inner = new MockProvider(
    { id: 'mock', type: 'mock', latencyMs: 0, chunkDelayMs: 0, failRate: 0, failWith: 'server' },
    { clock: new ManualClock(), random: () => 0 },
  );

  async chat(req: ChatRequest, ctx: CallContext): Promise<ChatResponse> {
    this.requests.push(req);
    const res = await this.inner.chat(req, ctx);
    this.generated.push(...(res.toolCalls ?? []).map((c) => c.arguments), res.content);
    return res;
  }

  async *chatStream(req: ChatRequest, ctx: CallContext): AsyncIterable<ChatChunk> {
    this.requests.push(req);
    for await (const chunk of this.inner.chatStream(req, ctx)) {
      if (chunk.type === 'tool_call_delta') this.generated.push(chunk.argumentsDelta);
      yield chunk;
    }
  }
}

let gateway: RunningGateway | undefined;

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

async function setup(): Promise<{ client: GatewayClient; provider: RecordingProvider }> {
  const provider = new RecordingProvider();
  gateway = await startGateway({ provider });
  const client = new GatewayClient({
    baseUrl: gateway.url,
    apiKey: DEMO_KEY,
    clock: gateway.clock,
    random: () => 0,
  });
  return { client, provider };
}

const tools: Tool[] = [
  {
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
  },
  { type: 'function', function: { name: 'get_time' } },
];
const EMAIL = 'jane.doe@example.com';
const PLACEHOLDER = /<EMAIL_1_[0-9a-f]{8}>/;

describe('tool calling through the SDK', () => {
  it('returns a typed tool call with null content and finish_reason tool_calls', async () => {
    const { client } = await setup();
    const completion = await client.chat.completions.create({
      model: 'default',
      messages: [{ role: 'user', content: 'call:get_time call:lookup_order email=a@b.co' }],
      tools,
    });
    const [choice] = completion.choices;
    expect(choice?.finish_reason).toBe('tool_calls');
    expect(choice?.message.content).toBeNull();
    expect(choice?.message.tool_calls?.map((c) => c.function.name)).toEqual([
      'get_time',
      'lookup_order',
    ]);
    const lookup = choice?.message.tool_calls?.[1];
    expect(lookup && parseToolArguments(lookup)).toEqual({ ok: true, value: { email: 'a@b.co' } });
  });

  it('assembles streamed tool calls in collect(), equal to the non-streamed ones', async () => {
    const { client } = await setup();
    const messages: ChatMessage[] = [
      { role: 'user', content: 'call:lookup_order email="a long value, split into fragments"' },
    ];
    const whole = await client.chat.completions.create({ model: 'default', messages, tools });
    const stream = await client.chat.completions.create({
      model: 'default',
      messages,
      tools,
      stream: true,
    });
    const collected = await stream.collect();
    expect(collected.finishReason).toBe('tool_calls');
    expect(collected.text).toBe('');
    expect(collected.toolCalls).toEqual(
      whole.choices[0]?.message.tool_calls?.map((c) => ({
        id: c.id,
        name: c.function.name,
        arguments: c.function.arguments,
      })),
    );
  });

  it('completes a round trip: tool call, tool result, final answer', async () => {
    const { client } = await setup();
    const messages: ChatMessage[] = [{ role: 'user', content: 'What time is it? call:get_time' }];
    const first = await client.chat.completions.create({ model: 'default', messages, tools });
    const reply = first.choices[0]?.message;
    if (!reply?.tool_calls) throw new Error('expected a tool call');
    messages.push(reply);
    for (const call of reply.tool_calls) {
      messages.push({ role: 'tool', tool_call_id: call.id, content: '12:00 UTC' });
    }
    const second = await client.chat.completions.create({ model: 'default', messages, tools });
    expect(second.choices[0]).toMatchObject({
      finish_reason: 'stop',
      message: {
        content: 'This is a deterministic mock response from mock-1. Tool results: 12:00 UTC',
      },
    });
  });

  it.each([false, true])(
    'masks the e-mail for the provider and gives the tool the real one (stream: %s)',
    async (stream) => {
      const { client, provider } = await setup();
      const messages: ChatMessage[] = [
        { role: 'user', content: `Where are my orders? call:lookup_order email=${EMAIL} thanks` },
      ];
      let call: { id: string; arguments: string } | undefined;
      if (stream) {
        const s = await client.chat.completions.create({
          model: 'default',
          messages,
          tools,
          stream: true,
        });
        call = (await s.collect()).toolCalls[0];
      } else {
        const c = await client.chat.completions.create({ model: 'default', messages, tools });
        const first = c.choices[0]?.message.tool_calls?.[0];
        call = first && { id: first.id, arguments: first.function.arguments };
      }
      // The tool receives the real address...
      expect(call && parseToolArguments(call.arguments)).toEqual({
        ok: true,
        value: { email: EMAIL },
      });
      // ...while the provider only ever saw, and wrote, the placeholder.
      expect(JSON.stringify(provider.requests)).not.toContain(EMAIL);
      expect(provider.requests[0]?.messages[0]?.content).toMatch(PLACEHOLDER);
      expect(provider.generated.join('')).toMatch(PLACEHOLDER);
      expect(provider.generated.join('')).not.toContain(EMAIL);

      // The tool's result mentions the address again; the provider sees the same placeholder.
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: call?.id ?? '',
            type: 'function',
            function: { name: 'lookup_order', arguments: call?.arguments ?? '' },
          },
        ],
      });
      messages.push({
        role: 'tool',
        tool_call_id: call?.id ?? '',
        content: JSON.stringify({ owner: EMAIL, orders: ['A-1'] }),
      });
      const answer = await client.chat.completions.create({ model: 'default', messages, tools });
      const second = provider.requests[1];
      expect(JSON.stringify(second)).not.toContain(EMAIL);
      const placeholder = PLACEHOLDER.exec(second?.messages[0]?.content ?? '')?.[0] ?? '';
      expect(second?.messages[2]?.content).toContain(placeholder);
      expect(answer.choices[0]?.message.content).toContain(`"owner":"${EMAIL}"`);
    },
  );

  it.each([
    [
      'tool_choice without tools',
      { tool_choice: 'auto' },
      [{ role: 'user', content: 'x' }],
      'tool_choice: requires "tools"',
    ],
    [
      'a tool result that answers no call',
      { tools },
      [
        { role: 'user', content: 'x' },
        { role: 'tool', tool_call_id: 'call_x', content: 'r' },
      ],
      'messages[1].tool_call_id: does not match a tool call of the preceding assistant message',
    ],
    [
      'invalid arguments in history',
      { tools },
      [
        { role: 'user', content: 'x' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'c', type: 'function', function: { name: 'get_time', arguments: '{oops' } },
          ],
        },
        { role: 'tool', tool_call_id: 'c', content: 'r' },
      ],
      'messages[1].tool_calls[0].function.arguments: must be a JSON object encoded as a string',
    ],
  ] as const)('reports %s as validation_failed', async (_name, extra, messages, message) => {
    const { client } = await setup();
    const error = await client.chat.completions
      .create({ model: 'default', messages, ...extra })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(GatewayApiError);
    expect((error as GatewayApiError).code).toBe('validation_failed');
    expect((error as GatewayApiError).status).toBe(400);
    expect((error as GatewayApiError).message).toContain(message);
  });
});
