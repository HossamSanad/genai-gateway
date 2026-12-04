# @genai-gateway/sdk

Typed TypeScript client for genai-gateway. ESM, zero runtime dependencies, built on the web
platform only (`fetch`, `ReadableStream`, `AbortController`, `TextDecoder`), so it runs on Node.js
22+ and in any runtime that has those.

```ts
import { GatewayApiError, GatewayClient } from '@genai-gateway/sdk';

const client = new GatewayClient({
  baseUrl: 'http://localhost:8080',
  apiKey: process.env.GATEWAY_API_KEY!,
});

// Non-streaming
const completion = await client.chat.completions.create({
  model: 'default',
  messages: [{ role: 'user', content: 'Hello' }],
});
console.log(completion.choices[0]?.message.content, completion.usage);

// Streaming: an AsyncIterable of typed chunks
const stream = await client.chat.completions.create({ model: 'default', messages, stream: true });
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta.content ?? '');
// ...or: const { text, usage, finishReason } = await stream.collect();

// A prompt template defined in the gateway's config (mutually exclusive with `messages`)
await client.chat.completions.create({
  model: 'default',
  template: { id: 'summarize', variables: { text } },
});

// Response metadata next to the body
const { data, meta } = await client.chat.completions
  .create({ model: 'default', messages })
  .withMeta();
meta.requestId;
meta.provider;
meta.upstreamModel;
meta.upstreamAttempts;
meta.attempts;
meta.rateLimit;

await client.models.list();
```

The return type of `create()` follows `stream`: `APIPromise<ChatCompletion>` without it,
`APIPromise<ChatCompletionStream>` with `stream: true`. Passing both `messages` and `template`, or
neither, is a type error.

## Tool calling

The OpenAI wire format: `tools`, `tool_choice`, `parallel_tool_calls`, assistant messages with
`tool_calls`, and `tool` messages with the result of each call. The SDK does not run tools and has
no agent loop; your code decides what to execute.

```ts
import { parseToolArguments, type ChatMessage, type Tool } from '@genai-gateway/sdk';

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
];
const messages: ChatMessage[] = [{ role: 'user', content: 'Where is my order?' }];

const completion = await client.chat.completions.create({ model: 'default', messages, tools });
const reply = completion.choices[0]!.message;
if (reply.tool_calls) {
  messages.push(reply); // the reply is valid history as it is
  for (const call of reply.tool_calls) {
    const args = parseToolArguments(call); // { ok: true, value } or { ok: false, error }
    const result = args.ok ? await lookupOrder(args.value) : `Invalid arguments: ${args.error}`;
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
  }
  // ...and call create() again with the results.
}

// Streaming: fragments arrive in chunk.choices[0].delta.tool_calls; collect() assembles them.
const stream = await client.chat.completions.create({
  model: 'default',
  messages,
  tools,
  stream: true,
});
const { text, toolCalls, finishReason } = await stream.collect();
// toolCalls: [{ id, name, arguments }] in index order
```

- Types: `ChatCompletionMessage` is `{ content: string }` without tool calls and
  `{ content: string | null, tool_calls }` with them, so checking `tool_calls` narrows `content`.
  In requests, an assistant message may have `null` or no `content` only together with
  `tool_calls`. Because `assistant` has these two shapes, an object typed `{ role: Role }` is no
  longer assignable to `ChatMessage` without narrowing the role first.
- Execute calls only when the finish reason is `tool_calls`. With `length` the model ran out of
  tokens, and with `content_filter` the gateway cut the stream: in both cases the last call's
  arguments may be incomplete.
- `parseToolArguments` accepts a `ToolCall`, a collected call or the arguments text. It returns a
  result instead of throwing, because models do produce invalid JSON, and it accepts only a JSON
  object. It does not validate against the tool's schema.
- With PII masking on, the model sees placeholders such as `<EMAIL_1_3f9a2c7e>`; the arguments you
  receive carry the real values again, so the tool gets what the user typed.
- The gateway validates the conversation as OpenAI does (see the gateway's architecture document):
  each `tool` message must answer a call of the assistant message right before it, every call must
  be answered, and history arguments must be a JSON object.

## Errors

Every error extends `GatewayError`:

| Class                    | When                                                                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------------------- |
| `GatewayApiError`        | The gateway answered with its error envelope, or sent one mid-stream (`inStream: true`)                  |
| `GatewayConnectionError` | No response (refused, reset, DNS), or the connection was lost while reading a body                       |
| `GatewayTimeoutError`    | `timeoutMs` elapsed                                                                                      |
| `GatewayAbortError`      | The caller's `signal` fired or `stream.abort()` was called; `cause` is the abort reason                  |
| `GatewayProtocolError`   | The response broke the protocol: unexpected shape, malformed event, a stream that ended without `[DONE]` |

`GatewayApiError` carries `status`, `code` (a union of every documented error code, so a
`switch` is exhaustive), `type`, `requestId`, `traceId`, `retryAfterMs`, `upstreamAttempts` and
`attempts`. The API key is never part of an error message; text from the server is redacted
should it ever contain it.

## Retries

Retried automatically, up to `maxRetries` (default 2), only before any response data was used:

- `429` (`rate_limit_exceeded`), `503` (`upstream_unavailable`, `limits_unavailable`), `502`
  (`upstream_error`), `504` (`upstream_timeout`), and `408` from Node's HTTP server;
- connection failures before the response headers (the gateway aborts the upstream call of a client
  that went away and charges at most its prompt).

Backoff before retry `n` is `random() * min(maxDelayMs, baseDelayMs * 2^n)` (full jitter, defaults
500 ms and 8 s), raised to the server's `retry-after`. A `retry-after` above `maxRetryAfterMs`
(default 60 s), such as `quota_exceeded` until UTC midnight, is not waited for: the error is
thrown at once with `retryAfterMs`.

Never retried: other `4xx` and `500`, timeouts (the gateway may still be working on, and charging
for, the request), a success response whose body was cut off, and anything once a stream has been
returned. Clock and jitter are injectable (`clock`, `random`) for deterministic tests.

## Timeouts and cancellation

`timeoutMs` (default 120 s, per attempt, also per request) bounds the wait for the response
headers and, for a non-streamed response, its body. For a stream it is an idle timeout: the
longest wait for the next chunk, never counting time the consumer spends on a chunk.

Leaving a `for await` loop early, calling `stream.abort()`, or aborting the request's `signal`
cancels the HTTP request and releases the connection; the gateway then aborts its upstream call.
A stream that is neither iterated nor aborted keeps its connection open until it is garbage
collected, so always do one of the two.
