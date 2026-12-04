# 0018. Tool calling: translation, masking inside JSON arguments, filtering

Status: Accepted. Replaces the "tools are rejected by validation" cost of
[0002](0002-provider-neutral-domain-openai-edge.md); extends
[0006](0006-pii-masking-tokenised-placeholders.md) and
[0007](0007-content-filter-ordering-and-window.md) to tool traffic.

## Context

Clients use the OpenAI tool-calling format: the request offers `tools`, the model answers with
`tool_calls` whose `arguments` are JSON text, the client runs the tools and sends each result back
as a `tool` message. The gateway must carry this through a provider-neutral domain model, to
Anthropic as well as to OpenAI-compatible servers, without weakening what it guarantees for text:
PII never reaches the provider, policy rules see what crosses the provider boundary, every token
the upstream produced is charged, and no content reaches logs, metrics or traces. Two things are
new: arguments are JSON, so placeholders sit inside string literals; and a call is something the
client executes, so a truncated or blocked call must not look complete.

## Decision

**Edge** (`routes/openai-format.ts`). Strict validation as for text, with the rules OpenAI
applies: tool names match `^[a-zA-Z0-9_-]{1,64}$` and are unique; at most 128 tools (OpenAI's
limit); `parameters` is a JSON object whose `type`, if given, is `object`; `tool_choice` and
`parallel_tool_calls` require `tools`, and a named `tool_choice` must name one of them; an
assistant message needs `content` or `tool_calls`; call ids are unique within a message; history
arguments are a JSON object encoded as a string (validated here, for every provider, so
behaviour does not depend on which target serves the request); each `tool` message answers, once,
a call of the assistant message right before it (only other `tool` messages may come between),
and every call is answered before the next non-`tool` message. Messages name the field, never the
value. Responses carry `message.tool_calls`, `content: null` when there is no text, and
`finish_reason: tool_calls`; streams send OpenAI's fragments, `id`, `type` and `name` on a call's
first fragment and argument pieces after it.

**Domain** (`domain/types.ts`). `ToolDefinition`, `ToolChoice`, `ToolCall`, assistant messages
with optional `toolCalls`, a `tool` role with `toolCallId`, finish reason `tool_calls`, and the
chunk `{ type: 'tool_call_delta', index, id?, name?, argumentsDelta }`. Indexes are dense, in
order of each call's first fragment, and that fragment carries `id` and `name`. Text-only
requests produce the same domain values and wire output as before.

**Adapters** (`providers/`).

| Concern               | OpenAI-compatible                                                                                                                                                                                                                                           | Anthropic                                                                                                                                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool definitions      | Passed through (`strict` included)                                                                                                                                                                                                                          | `{ name, description, input_schema }`; `input_schema` defaults to `{ type: object, properties: {} }` and gets `type: object` when missing; `strict` is not sent                                                   |
| `tool_choice`         | Passed through, or emulated (below)                                                                                                                                                                                                                         | `auto` → `auto`, `required` → `any`, a function → `{ type: tool, name }`, `none` → `{ type: none }`                                                                                                               |
| `parallel_tool_calls` | Passed through, or emulated (below)                                                                                                                                                                                                                         | `false` → `disable_parallel_tool_use: true` on the tool choice (not with `none`)                                                                                                                                  |
| Calls in history      | `tool_calls`, `content: null` when there is no text                                                                                                                                                                                                         | `tool_use` blocks after the text, arguments parsed into `input`                                                                                                                                                   |
| Tool results          | `role: tool` messages                                                                                                                                                                                                                                       | `tool_result` blocks in a user turn; consecutive results share one turn, and user text that follows joins it after the results, so roles alternate                                                                |
| Calls in a response   | `message.tool_calls`; arguments as an object are serialised; a missing id is generated; a call without a name is `server`                                                                                                                                   | `tool_use` blocks, `input` re-serialised as JSON                                                                                                                                                                  |
| Finish reason         | `tool_calls` whenever calls were made (older Ollama versions report `stop`), `length` and `content_filter` kept                                                                                                                                             | `stop_reason: tool_use` → `tool_calls`                                                                                                                                                                            |
| Streamed calls        | Fragments re-indexed: a fragment continues a call when its `index` is known and it has no other `id`, or, without `index`, when it carries neither id nor name, or the latest call's id; anything else starts a new call, so two calls never share an index | `content_block_start` (tool_use) gives id and name, `input_json_delta` the arguments; the index counts tool blocks only; a block that streams no input is closed with `{}`, matching the non-streamed `input: {}` |

**Servers that ignore `tool_choice`.** Ollama 0.40.19 accepts `tool_choice` and
`parallel_tool_calls` and ignores both: with qwen2.5:1.5b it called a tool in 10 of 10 requests
under `none`, called the other tool under a named choice, answered in text under `required`, and
made two calls in 10 of 10 requests under `parallel_tool_calls: false` (captured in
`packages/gateway/test/fixtures/ollama`). Passing them through would let a client that asked for no
call receive one. An `openai-compatible` provider therefore takes `toolChoice: native` (the
default: sent as they are) or `emulated`, where neither field is sent and the gateway applies them
itself as far as it can: `none` offers the upstream no tools (exact), a named function offers only
that tool (the model can call no other, but may still answer in text), `auto` and `required` offer
all tools (`required` is not enforced), and `parallel_tool_calls: false` keeps the first call of
the response and drops the others, streamed or not (they were generated, so they are charged).
With the live model, `none` went from 10 of 10 requests calling a tool to 0 of 10, and
`parallel_tool_calls: false` from 10 of 10 responses with two calls to 10 of 10 with one. A named
choice is weaker than on OpenAI: asked "What time is it?" with only `get_time` offered, the model
called it in 5 of 10 requests and answered in text otherwise (with every tool offered it called
`get_time` in 10 of 10), so emulation guarantees that no other tool is called, not that the named
one is ([live testing](../live-testing.md)).

Malformed argument JSON from an upstream is passed through unchanged: the client decides what to
do with it. A stream that ends without its terminator fails as before, also in the middle of a
call. The mock provider calls tools deterministically (markers in the prompt, arguments from the
schema), so tests, examples and CI need no model.

**Masking in** (`pipeline/masking.ts`, `pipeline/json-text.ts`). Tool results and history
arguments are masked as JSON when they parse: string literals are decoded and masked (so
`jane\u0040example.com` is caught), keys included (a key is only rewritten when it is itself
PII, which no schema key is, while maps keyed by e-mail address are common in tool results), and
integer literals too (a card number written as a number becomes a string holding the
placeholder). Rewriting is token by token: every untouched byte stays, so formatting and integers
beyond 2^53 survive, which parsing and re-serialising would not. Text that is not JSON is masked
as plain text. Tool definitions, names and call ids are not masked: the developer writes them and
the model needs them verbatim. One mapping per request, so a value has one placeholder across
text, results and arguments. The per-request token must not occur in any of those, nor in the
decoded form of the JSON the model reads.

**Masking out.** A generated argument is restored in JSON mode: a placeholder written with `<`
and `>` or with the `\u003c` / `\u003e` escapes (Go's `encoding/json`, which Ollama is written with,
escapes them by default) is replaced by the value JSON-string-escaped, so the arguments stay
valid and decode to the original value whatever it contains. A placeholder with another
request's token, or mangled, stays as it is. Streams keep one hold-back for the text and one per call (`StreamUnmasker` in text or JSON
mode), each holding only the longest suffix that is a proper prefix of one of the request's
placeholder forms; fragments of one call are never reordered, a call's first fragment is passed on
at once, and everything held is flushed before `done`. Held arguments are not flushed when the
next call starts: a well-formed call ends in `}`, which is no placeholder prefix, so its hold-back
is already empty by then, and flushing early would split a placeholder in a stream that
interleaves calls.

**Content filter** (`pipeline/content-filter.ts`). Rules see tool results, arguments in history
and generated arguments in their decoded view: the JSON text with string escapes replaced by the
characters they denote (`JsonUnescaper`, lexical, so it works on a stream prefix). On raw text an
escape hides a match (`\u0041` for `A`); on extracted values alone a rule could not match across
a key and its value. Input rules also see the tool definitions (name, description, decoded
schema), which the model reads like a prompt. Streams keep one window and one hold-back per call,
in characters as received; a block in arguments ends the stream exactly as for text, with the
call's held fragments dropped, so the client is left with a truncated call under
`finish_reason: content_filter`. When a new call starts, earlier calls' held fragments are
released. A flag rule counts once per stream.

**Accounting and telemetry.** Prompt estimates include tool definitions, history calls (ids,
names, arguments) and tool-result ids; completion estimates include each call's name and
arguments. Streams count with one `TokenCounter` per channel (`CompletionCounter`), so memory
grows with the number of calls, not their length, and the count equals the estimate of the
assembled response however it was fragmented. `gateway_tool_calls_total{model,provider}` counts
generated calls; tool names are client data, unbounded, and are never a label, a span attribute
or a log field. The root span carries `gateway.response.tool_calls` (a count) and the access log
`toolCalls`.

## Consequences

- Clients use tools through any configured provider with the OpenAI format, and fall back between
  OpenAI-compatible servers and Anthropic without changing anything.
- The tool receives the user's real values while the provider only sees placeholders; a model
  that writes a placeholder with JSON escapes is still restored.
- Cost: validation is stricter than some upstreams. History arguments must be a JSON object and
  every call must be answered, also for a provider that would accept less.
- Cost: a masked integer comes back as a string; a client that echoes a card number as a JSON
  number gets a string back in later turns.
- Cost: with the content filter on, a call's last `holdBackChars` characters arrive only when the
  next call starts or the stream ends, like text.
- Cost: usage is computed on what the provider saw, so masked arguments are charged as
  placeholders; the estimates are the gateway's tokeniser, not the provider's.
- Cost: on a provider with `toolChoice: emulated`, `required` is a request the model may ignore,
  and a named choice only narrows the tools offered; the client still gets `finish_reason: stop`
  with text in those cases, as the SDK's loop expects.
- Cost: a client that ignores the finish reason may execute a call the filter cut or the token
  limit truncated. The SDK documents that calls are executed only on `tool_calls`.

Deliberately not supported:

- Anthropic server tools (web search, code execution) and their `server_tool_use` blocks; only
  client tools of type `function`. Other content blocks (thinking, server tool results) are
  skipped.
- `strict` structured-output semantics on Anthropic: the flag is not sent, so the schema is a
  hint there, not a guarantee.
- The legacy `functions` and `function_call` request fields (rejected as unknown keys) and a
  legacy `function_call` in an upstream response (ignored).
- Content parts: images, and tool results as arrays of parts; `content` is a string. There is
  no `is_error` flag on tool results (OpenAI has none).
- Anthropic requires tool-use ids to match `^[a-zA-Z0-9_-]+$`. Ids from OpenAI (`call_...`) and
  Anthropic (`toolu_...`) do; history with other ids is rejected by Anthropic as a `client`
  error.

## Alternatives rejected

- Parsing arguments and re-serialising them after masking: reformats the text and rounds
  integers beyond 2^53.
- Masking only string values: maps keyed by e-mail address and card numbers written as numbers
  would reach the provider.
- Filtering the raw JSON text: escapes hide matches. Filtering extracted string values: rules
  aimed at structure (`"cmd"\s*:\s*"rm`) could not match, and a stream would need an incremental
  JSON parser.
- Buffering each call until it is complete before filtering or restoring it: memory grows with
  the call, and arguments stop streaming.
- Flushing a call's masking hold-back when the next call starts: no effect for well-formed calls,
  wrong for upstreams that interleave calls.
- For servers that ignore `tool_choice`: checking the response against it and failing the
  attempt (to retry or fall back). A stream would have to be buffered until it is known whether a
  call comes, the failure would count against a healthy target's circuit breaker, and a retry
  costs a full generation with no better odds. Rejecting `required` and named choices for such a
  provider would break fallback chains whose later targets honour them.
- Labelling metrics or spans with tool names: client-supplied and unbounded.
