# Captured Ollama traffic

Exact bytes exchanged between the gateway's `openai-compatible` adapter and a real Ollama server,
replayed by `test/integration/ollama-recorded.test.ts` and `test/unit/openai-compatible-tools.test.ts`.

- Ollama 0.40.19 (Homebrew bottle `ollama 0.40.19_1`, macOS arm64, Metal), its OpenAI-compatible
  endpoint `/v1/chat/completions`.
- Model `qwen2.5:1.5b`, digest `65ec06548149b04c096a120e4a6da9d4017ea809c91734ea5631e89f96ddc57b`
  (Q4_K_M, 986 MB).
- Captured on 4 December 2026 with `examples/ollama/record-proxy.mjs` between the gateway (config
  `examples/ollama/gateway.config.yaml`, masking and content filter on) and Ollama. Each
  `*.request.json` is the body the gateway sent; each `*.response.*` is Ollama's response body as
  received. No headers are kept, and nothing in them comes from the capturing machine.

| Fixture                | What the client asked                                                               | What Ollama did                                                                                                               |
| ---------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `chat`                 | A short answer, `temperature: 0`                                                    | `usage` with `prompt_tokens_details`                                                                                          |
| `chat-stream`          | The same, streamed (the adapter sends `stream_options.include_usage`)               | One chunk per token, a finish chunk, then `usage` (and llama.cpp `timings`) in a chunk with `choices: []`                     |
| `tool-call`            | Order lookup by e-mail address; the address is masked                               | One call, `index` present, the placeholder written with `\u003c`/`\u003e` escapes, `finish_reason: tool_calls`, `content: ""` |
| `tool-call-stream`     | The tool-calling example's first turn, streamed                                     | Each call whole in one fragment, `index` 0 and 1, `id` on each, escaped placeholder, `finish_reason: tool_calls`              |
| `parallel-calls`       | Two tools needed, `parallel_tool_calls: false`                                      | Two calls anyway: the flag is ignored                                                                                         |
| `tool-choice-none`     | `tool_choice: "none"`                                                               | Called a tool anyway, and dropped the placeholder's angle brackets                                                            |
| `tool-choice-named`    | `tool_choice` naming `get_time`                                                     | Called `lookup_order`                                                                                                         |
| `tool-choice-required` | `tool_choice: "required"`, a question that needs no tool                            | Answered in text, no call                                                                                                     |
| `model-not-found`      | A model that is not pulled (sent through the proxy by hand, in the gateway's shape) | `404` with an OpenAI-style error body, `type: not_found_error`                                                                |

Placeholders carry a per-request token (`<EMAIL_1_cd30bcd6>`); the tests substitute the token of
the request they make before replaying a response.
