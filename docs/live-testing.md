# Live testing against a real model

Every adapter test replays recorded or documented upstream formats through fake servers. This
document records what happened when the gateway was run against a real model, what that found,
and what is still unverified. Run on 4 December 2026 on one Apple M5 laptop (macOS, Metal), all
over loopback.

| Component | Version                                                                                                                          |
| --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Server    | Ollama 0.40.19 (Homebrew `ollama 0.40.19_1`), its OpenAI-compatible endpoint `/v1/chat/completions`                              |
| Model     | `qwen2.5:1.5b`, Q4_K_M, 986 MB, digest `65ec06548149b04c096a120e4a6da9d4017ea809c91734ea5631e89f96ddc57b` (tools: yes)           |
| Gateway   | this repository from commit `aaed86e` on, config [`examples/ollama/gateway.config.yaml`](../examples/ollama/gateway.config.yaml) |

The config routes the alias `default` to Ollama with the mock as fallback and `ollama` to Ollama
alone, with masking and the content filter on. A 1.5B model with tool support was chosen to
keep the download under 1 GB; it called a tool in 90 % of the requests below. It is weak at
copying odd strings, which shows in the masking numbers; a larger model is likely to do better
there, which was not measured.

## Results

| Scenario                                                                | Result against the real model                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Non-streamed chat                                                       | Works. Usage is Ollama's own count, passed through.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Streamed chat                                                           | Works. Ollama sends one chunk per token, then the finish chunk, then usage in a separate chunk with `choices: []` when asked with `stream_options.include_usage` (which the adapter always sends), so the estimator does not run. 450-token answer, 5 runs each: first token after 27 to 44 ms from Ollama directly, 30 to 44 ms through the gateway with masking and filter off (449 chunks passed one for one), 75 to 78 ms with both on (445 chunks: the filter's 32-character hold-back, about 6 tokens at 9 ms each). |
| Prompt template                                                         | Works.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Masking round trip (e-mail, IBAN, card; "repeat them back")             | The provider only ever saw placeholders (checked on the wire through a recording proxy). All three real values came back in 53 of 80 requests (66 %); with the same prompt sent to Ollama unmasked, 31 of 40 (78 %). Every placeholder the model copied intact was restored; the rest it had mangled (`<EMAIL`, `<EMAIL>`, `_IBAN`), so the client got the mangled text.                                                                                                                                                   |
| Tool call, non-streamed and streamed                                    | The model called a tool in 72 of 80 requests; the arguments parsed as JSON every time (the live suite asserts it), `finish_reason` was `tool_calls`, and the placeholder in `<`/`>` escapes when intact. `lookup_order` received the real address in 32 of 80 requests (40 %), against 39 of 40 unmasked: in most of the rest the model wrote `<EMAIL>` without the token.                                                                                                                                                 |
| Streamed tool-call format                                               | Each call whole in one fragment, with `id`, `index` (0, 1, ...) and `type`; `content: ""` alongside; `finish_reason: tool_calls`. Older Ollama versions, which the adapter also handles, omitted `index` and reported `stop`.                                                                                                                                                                                                                                                                                              |
| `examples/tool-calling` agent loop                                      | Ran end to end: two calls, the tool received `jane.doe@example.com`, the recording proxy showed only `<EMAIL_1_…>` going to Ollama in both turns, and the model answered from the results.                                                                                                                                                                                                                                                                                                                                 |
| `tool_choice: none`                                                     | Ignored by Ollama: a tool was called in 10 of 10 requests. With `toolChoice: emulated` (the fix below), 0 of 10.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tool_choice` naming a function                                         | Ignored by Ollama: asked for `get_time`, the model called `lookup_order` in 9 of 10 requests. Emulated (only the named tool offered), no other tool can be called; asked "What time is it?", the model called `get_time` in 5 of 10 and answered in text otherwise.                                                                                                                                                                                                                                                        |
| `tool_choice: required`                                                 | Ignored: for a question that needs no tool, 0 of 10 requests called one, natively or emulated. Not enforceable by the gateway.                                                                                                                                                                                                                                                                                                                                                                                             |
| `parallel_tool_calls: false`                                            | Ignored by Ollama: two calls in 10 of 10 requests. Emulated, one call in 10 of 10, streamed and not.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Ollama stopped before a run                                             | `default` answered 200 from the mock: the first request after 3 attempts (2 on Ollama, connection refused), the second after 2 (the third failure opened the circuit), then 1 (circuit open, straight to the mock). `ollama` alone: 503 `upstream_unavailable` with 0 attempts.                                                                                                                                                                                                                                            |
| Ollama restarted                                                        | After the 10 s cooldown the first request was the half-open probe; Ollama served it in 0.33 s (including loading the model), and `gateway_circuit_state` went back to 0.                                                                                                                                                                                                                                                                                                                                                   |
| Ollama stopped mid-run                                                  | A non-streamed request fell back to the mock (3 attempts). A stream 1.5 s in ended with the SSE error event `upstream_unavailable` and no `[DONE]`; the tenant was charged the estimate (143 completion tokens).                                                                                                                                                                                                                                                                                                           |
| Client disconnect mid-stream                                            | The gateway aborted the upstream request; Ollama's log shows `srv stop: cancel task` within 2 ms of the disconnect and the slot idle, so generation stopped.                                                                                                                                                                                                                                                                                                                                                               |
| `timeoutMs: 25`                                                         | Non-streamed: two timed-out attempts, then the mock (3 attempts); `ollama` alone: 504 `upstream_timeout`. Ollama logged each abandoned request and cancelled it. A short streamed answer whose first token came within 25 ms was served by Ollama.                                                                                                                                                                                                                                                                         |
| Slow reader (`timeoutMs: 2000`, client stalls 5 s, then reads 13 KiB/s) | 2 293 and 3 000-token answers (the second cut by `max_tokens`, `finish_reason: length`) completed with `[DONE]`: the stall did not trigger the idle timeout. Ollama finished generating in 29 s while the client read for 50 s: about 600 KB fitted into the loopback socket buffers, so Ollama was never slowed down, and the access log records the request as complete when the last byte was written (29 s).                                                                                                           |
| Model not pulled                                                        | Ollama answers 404 `not_found_error`; the gateway classifies it `not_found`, does not retry, and falls back (2 attempts).                                                                                                                                                                                                                                                                                                                                                                                                  |

Token estimates, checked against Ollama's counts for five prompts (`temperature: 0`): completion
estimates were 0.75 to 1.01 times Ollama's count (0.75 only for a 4-token answer); prompt
estimates were about 30 tokens low on every prompt (7 against 35 for "Say hello in five words."),
because Ollama counts the chat template and Qwen's default system prompt, which the gateway never
sees. The estimator only runs when a server reports no usage; Ollama 0.40.19 always reported it.

## Defects found and fixed

1. **`stream_options` rejected** (`c0d175e`). The request schema rejects unknown keys, and
   `stream_options` was one, so any OpenAI client that streams with `include_usage` (the first
   probe of this run did) got `400 validation_failed`. It is now accepted with `stream: true` and
   rejected without it, as OpenAI does; usage is on the final chunk either way.
2. **`tool_choice` and `parallel_tool_calls` silently ignored** (`aaed86e`). The gateway passed them
   through and Ollama ignored them, so a client asking for no tool call received one. Providers now
   take `toolChoice: emulated`; the decision, what it can and cannot enforce, and the alternatives
   are in [ADR 0018](adr/0018-tool-calling.md).

The captured bytes behind both, and behind the formats in the table, are in
[`packages/gateway/test/fixtures/ollama`](../packages/gateway/test/fixtures/ollama/README.md) and
replayed by `test/integration/ollama-recorded.test.ts` in every `npm test`.

## What is still unverified

- **The hosted OpenAI and Anthropic APIs.** No request has been sent to either; their adapters are
  tested only against recorded and documented formats.
- **Other OpenAI-compatible servers** (vLLM, LM Studio) and other Ollama versions. The adapter
  still accepts the older Ollama stream format (calls without `index`, `stop` as finish reason),
  but only from the documented shape.
- **Larger models.** Placeholder survival was measured on a 1.5B model only.
- **Real network latency and TLS.** Everything here ran over loopback.

## Reproducing

```sh
brew install ollama            # or see ollama.com
ollama serve                   # terminal 1, not as a login service
ollama pull qwen2.5:1.5b
npm ci && npm run build
GATEWAY_CONFIG=examples/ollama/gateway.config.yaml npm start          # terminal 2
node examples/ollama/measure.mjs                                       # masking and tool-call rates
LIVE_OPENAI_COMPAT_BASE_URL=http://localhost:11434/v1 LIVE_MODEL=qwen2.5:1.5b \
  LIVE_TOOL_CHOICE=emulated npm run test:live                          # the live suite
```

`measure.mjs` was run twice (20 requests per cell each time); the masking and tool-call figures
above are the sums. To see what Ollama receives, start `node examples/ollama/record-proxy.mjs` and
point the gateway at it with `OLLAMA_BASE_URL=http://127.0.0.1:11435/v1`. The failure scenarios
(stopping Ollama, timeouts, slow readers) were run by hand with the commands in
[`examples/ollama/README.md`](../examples/ollama/README.md).

The live suite (`packages/gateway/test/live`) is never part of `npm test` or CI: it has its own
Vitest config and skips itself without the variables. It asserts invariants, not wording: no raw
PII reaches the server, every intact placeholder is restored, streams end with `[DONE]` and usage,
`tool_choice: none` yields no call and `parallel_tool_calls: false` at most one (emulated), a missing
model falls back at once, a 1 ms timeout falls back, and a disconnect is recorded as 499.
