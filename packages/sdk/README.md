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
