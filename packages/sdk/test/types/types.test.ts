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
    const badRole = () =>
      // @ts-expect-error -- unknown role
      client.chat.completions.create({ model: 'm', messages: [{ role: 'tool', content: 'x' }] });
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

describe('errors', () => {
  it('types the code as the union of the documented codes', () => {
    expectTypeOf<GatewayApiError['code']>().toEqualTypeOf<GatewayErrorCode | undefined>();
    expectTypeOf<'rate_limit_exceeded'>().toExtend<GatewayErrorCode>();
    expectTypeOf<'limits_unavailable'>().toExtend<GatewayErrorCode>();
    expectTypeOf<'teapot'>().not.toExtend<GatewayErrorCode>();
    expectTypeOf<GatewayApiError['retryAfterMs']>().toEqualTypeOf<number | undefined>();
  });
});
