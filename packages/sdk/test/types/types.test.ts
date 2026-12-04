/**
 * Type-level tests: checked by `tsc` (npm run typecheck); the runtime assertions are no-ops.
 * No request is sent: the calls live in functions that are never invoked.
 */
import { describe, expectTypeOf, it } from 'vitest';
import {
  type GatewayApiError,
  GatewayClient,
  type APIPromise,
  type ChatCompletion,
  type ChatCompletionChunk,
  type ChatCompletionCreateParams,
  type ChatCompletionStream,
  type CollectedCompletion,
  type GatewayErrorCode,
  type ResponseMeta,
  type ChatCompletionMessage,
  type ChatMessage,
  type CollectedToolCall,
  type Role,
  type ToolArgumentsResult,
  type ToolCall,
  type ToolCallDelta,
  type ToolChoice,
  parseToolArguments,
} from '../../src/index.js';

const client = new GatewayClient({
  baseUrl: 'http://gateway.test',
  apiKey: 'gk_types',
  fetch: () => Promise.reject(new Error('never called')),
});
const messages = [{ role: 'user', content: 'hi' }] as const;

describe('create() return type follows `stream`', () => {
  it('is a completion without stream or with stream: false', () => {
    const plain = () => client.chat.completions.create({ model: 'm', messages });
    const explicit = () => client.chat.completions.create({ model: 'm', messages, stream: false });
    expectTypeOf(plain).returns.toEqualTypeOf<APIPromise<ChatCompletion>>();
    expectTypeOf(explicit).returns.toEqualTypeOf<APIPromise<ChatCompletion>>();
    expectTypeOf<Awaited<ReturnType<typeof plain>>>().toEqualTypeOf<ChatCompletion>();
  });

  it('is a stream of chunks with stream: true', () => {
    const streamed = () => client.chat.completions.create({ model: 'm', messages, stream: true });
    expectTypeOf(streamed).returns.toEqualTypeOf<APIPromise<ChatCompletionStream>>();
    expectTypeOf<ChatCompletionStream>().toExtend<AsyncIterable<ChatCompletionChunk>>();
    expectTypeOf<ChatCompletionStream['collect']>().returns.toEqualTypeOf<
      Promise<CollectedCompletion>
    >();
  });

  it('is either when `stream` is only known as a boolean', () => {
    const params = { model: 'm', messages, stream: Math.random() > 0.5 };
    const either = () =>
      client.chat.completions.create(params satisfies ChatCompletionCreateParams);
    expectTypeOf(either).returns.toEqualTypeOf<APIPromise<ChatCompletion | ChatCompletionStream>>();
  });

  it('exposes metadata next to the body', () => {
    const withMeta = () => client.chat.completions.create({ model: 'm', messages }).withMeta();
    expectTypeOf(withMeta).returns.resolves.toEqualTypeOf<{
      data: ChatCompletion;
      meta: ResponseMeta;
    }>();
  });
});

describe('messages and template are mutually exclusive', () => {
  it('accepts either one', () => {
    const viaTemplate = () =>
      client.chat.completions.create({
        model: 'm',
        template: { id: 'summarize', variables: { text: 't' } },
      });
    expectTypeOf(viaTemplate).returns.toEqualTypeOf<APIPromise<ChatCompletion>>();
  });

  it('rejects both, and neither', () => {
    const both = () =>
      // @ts-expect-error -- messages and template together
      client.chat.completions.create({ model: 'm', messages, template: { id: 't' } });
    const neither = () =>
      // @ts-expect-error -- one of messages or template is required
      client.chat.completions.create({ model: 'm' });
    const streamingBoth = () =>
      // @ts-expect-error -- also for streams
      client.chat.completions.create({ model: 'm', messages, template: { id: 't' }, stream: true });
    expectTypeOf(both).toBeFunction();
    expectTypeOf(neither).toBeFunction();
    expectTypeOf(streamingBoth).toBeFunction();
  });

  it('rejects values outside the wire types', () => {
    // @ts-expect-error -- unknown role
    const unknownRole: ChatMessage = { role: 'developer', content: 'x' };
    const badRole = () => client.chat.completions.create({ model: 'm', messages: [unknownRole] });
    const badVariables = () =>
      client.chat.completions.create({
        model: 'm',
        // @ts-expect-error -- variables are strings
        template: { id: 't', variables: { n: 1 } },
      });
    expectTypeOf(badRole).toBeFunction();
    expectTypeOf(badVariables).toBeFunction();
  });
});

describe('tool calling', () => {
  const call: ToolCall = {
    id: 'c',
    type: 'function',
    function: { name: 'f', arguments: '{}' },
  };

  it('accepts tool messages and assistant messages with tool calls and null content', () => {
    const history = [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: null, tool_calls: [call] },
      { role: 'assistant', tool_calls: [call] },
      { role: 'tool', tool_call_id: 'c', content: 'r' },
    ] satisfies ChatMessage[];
    const withTools = () =>
      client.chat.completions.create({
        model: 'm',
        messages: history,
        tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
        tool_choice: { type: 'function', function: { name: 'f' } },
        parallel_tool_calls: false,
      });
    expectTypeOf(withTools).returns.toEqualTypeOf<APIPromise<ChatCompletion>>();
  });

  it('needs a narrowed role: { role: Role } could be an assistant message of either shape', () => {
    // @ts-expect-error -- `assistant` has two shapes (with and without tool calls)
    const fromRole = (role: Role, content: string): ChatMessage => ({ role, content });
    const narrowed = (role: Role, content: string): ChatMessage =>
      role === 'assistant' ? { role, content } : { role, content };
    expectTypeOf(fromRole).toBeFunction();
    expectTypeOf(narrowed).returns.toEqualTypeOf<ChatMessage>();
  });

  it('rejects an assistant message without content or tool calls, and a tool message without its id', () => {
    // @ts-expect-error -- content may only be null with tool calls
    const nullContent: ChatMessage = { role: 'assistant', content: null };
    // @ts-expect-error -- a tool message answers a call id
    const noId: ChatMessage = { role: 'tool', content: 'r' };
    // @ts-expect-error -- unknown tool_choice
    const choice: ToolChoice = 'any';
    expectTypeOf(nullContent).toBeObject();
    expectTypeOf(noId).toBeObject();
    expectTypeOf(choice).toEqualTypeOf<ToolChoice>();
  });

  it('narrows the reply content by its tool calls, and the reply can be sent back as history', () => {
    const message = {} as ChatCompletionMessage;
    if (message.tool_calls === undefined) {
      expectTypeOf(message.content).toEqualTypeOf<string>();
    } else {
      expectTypeOf(message.content).toEqualTypeOf<string | null>();
      expectTypeOf(message.tool_calls).toEqualTypeOf<ToolCall[]>();
    }
    const sendBack = (reply: ChatCompletionMessage): ChatMessage[] => [reply];
    expectTypeOf(sendBack).returns.toEqualTypeOf<ChatMessage[]>();
  });

  it('types streamed fragments, collected calls and argument parsing', () => {
    type Delta = ChatCompletionChunk['choices'][number]['delta'];
    expectTypeOf<NonNullable<Delta['tool_calls']>[number]>().toEqualTypeOf<ToolCallDelta>();
    expectTypeOf<CollectedCompletion['toolCalls']>().toEqualTypeOf<CollectedToolCall[]>();
    expectTypeOf(parseToolArguments).returns.toEqualTypeOf<ToolArgumentsResult>();
    const result = parseToolArguments('{}');
    if (result.ok) expectTypeOf(result.value).toEqualTypeOf<Record<string, unknown>>();
    else expectTypeOf(result.error).toEqualTypeOf<string>();
  });
});

describe('errors', () => {
  it('types the code as the union of the documented codes', () => {
    expectTypeOf<GatewayApiError['code']>().toEqualTypeOf<GatewayErrorCode | undefined>();
    expectTypeOf<'rate_limit_exceeded'>().toExtend<GatewayErrorCode>();
    expectTypeOf<'limits_unavailable'>().toExtend<GatewayErrorCode>();
    expectTypeOf<'teapot'>().not.toExtend<GatewayErrorCode>();
    expectTypeOf<GatewayApiError['retryAfterMs']>().toEqualTypeOf<number | undefined>();
  });
});
