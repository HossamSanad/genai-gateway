# A local Ollama model behind the gateway

The gateway in front of a real model on your machine, through Ollama's OpenAI-compatible
endpoint, with the mock provider as fallback and masking and the content filter on. What was
measured with this setup, and what it found, is in [docs/live-testing.md](../../docs/live-testing.md).
Not part of `npm run examples:smoke` (CI has no model).

```sh
brew install ollama                    # or see ollama.com
ollama serve                           # terminal 1
ollama pull qwen2.5:1.5b               # 986 MB, supports tool calling

# from the repository root
npm ci && npm run build
GATEWAY_CONFIG=examples/ollama/gateway.config.yaml npm start       # terminal 2
```

`OLLAMA_BASE_URL` (default `http://localhost:11434/v1`), `OLLAMA_MODEL` (default `qwen2.5:1.5b`),
`PORT` (default 8080) and `TIMEOUT_MS` (default 60000) override the config. Ollama ignores
`tool_choice` and `parallel_tool_calls`, so the provider is configured with
`toolChoice: emulated` and the gateway applies them itself (see
[ADR 0018](../../docs/adr/0018-tool-calling.md)).

Aliases: `default` (Ollama, then the mock) and `ollama` (Ollama only, so failures show). The
demo key is `gk_demo_local_development_only`.

## Output

Captured from real runs with Ollama 0.40.19 and `qwen2.5:1.5b`; a model is not deterministic, so
yours will differ.

The [tool-calling example](../tool-calling/README.md), unchanged, against the model:

```sh
node examples/tool-calling/index.mjs
```

```text
User: Where is my order, and what time is it? My e-mail is jane.doe@example.com. call:lookup_order email=jane.doe@example.com call:get_time

Turn 1: finish_reason=tool_calls usage={"prompt_tokens":234,"completion_tokens":57,"total_tokens":291}
  model called lookup_order({"email":"jane.doe@example.com"})
  tool lookup_order received {"email":"jane.doe@example.com"}
  model called get_time({"nil":{"nil":[]}})
  tool get_time received {"nil":{"nil":[]}}

Turn 2: finish_reason=stop usage={"prompt_tokens":374,"completion_tokens":28,"total_tokens":402}
Answer: Your order with the ID A-1042 has been shipped. The current time is 05:46 UTC.
```

Ollama received `<EMAIL_1_…>` wherever the address appears, in both turns; the model wrote the
placeholder back (as `<EMAIL_1_…>`) and the gateway restored it, so the tool got the real
address. The `get_time` arguments are what the model made up for a tool without parameters. A
1.5B model does not always copy the placeholder: in the measured runs `lookup_order` got the real
address in 40 % of requests, against 98 % without masking. `node examples/ollama/measure.mjs`
measures it on your machine.

A completion, the address restored in the answer:

```sh
curl -s http://localhost:8080/v1/chat/completions \
  -H 'Authorization: Bearer gk_demo_local_development_only' -H 'content-type: application/json' \
  -d '{"model":"default","messages":[{"role":"user","content":"Reply with one short sentence that includes my address, jane.doe@example.com."}]}'
```

```text
{"id":"chatcmpl-e1d3b49f-ec68-4d87-88b1-c3d1dc64d0e8","object":"chat.completion","created":1796363199,"model":"default","choices":[{"index":0,"message":{"role":"assistant","content":"I am located at jane.doe@example.com in China."},"finish_reason":"stop"}],"usage":{"prompt_tokens":52,"completion_tokens":21,"total_tokens":73}}
```

Streamed, a short answer arrives as one chunk: the content filter holds back the last 32
characters until it has seen them, so an answer shorter than that is released with the finish.
Longer answers stream token by token, 32 characters behind the model.

```text
data: {"id":"chatcmpl-b2c00d6a-0512-429f-93b9-99ed143c798e","object":"chat.completion.chunk","created":1796363200,"model":"default","choices":[{"index":0,"delta":{"role":"assistant","content":"Danube, Rhine, Volga"},"finish_reason":null}]}

data: {"id":"chatcmpl-b2c00d6a-0512-429f-93b9-99ed143c798e","object":"chat.completion.chunk","created":1796363200,"model":"default","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":38,"completion_tokens":9,"total_tokens":47}}

data: [DONE]
```

## Failure scenarios

With `curl -i` (or `-D -`) the headers show who answered:

- **Ollama down.** Stop `ollama serve` and send a request to `default`: it is answered by the mock
  (`x-gateway-provider: mock`). After three failed attempts the circuit opens and requests go
  straight to the mock; `ollama` answers `503 upstream_unavailable`. Start Ollama again: after
  `cooldownMs` (10 s) the next request probes it and closes the circuit
  (`curl -s localhost:8080/metrics | grep gateway_circuit_state`).
- **Timeouts.** `TIMEOUT_MS=25` makes most attempts time out: `default` falls back to the mock,
  `ollama` answers `504 upstream_timeout`, and Ollama's log shows the abandoned request cancelled.
- **Disconnects.** Stop a streaming `curl` with Ctrl-C: the gateway aborts the upstream request
  and Ollama's log shows `srv stop: cancel task`.

## Seeing what Ollama receives

`record-proxy.mjs` sits between the gateway and Ollama and appends every request and response
body to `ollama-traffic.jsonl`:

```sh
node examples/ollama/record-proxy.mjs                                   # terminal 3
OLLAMA_BASE_URL=http://127.0.0.1:11435/v1 GATEWAY_CONFIG=examples/ollama/gateway.config.yaml npm start
grep -c jane.doe ollama-traffic.jsonl                                   # 0 with masking on
```

It is a local debugging aid: with masking off, the file holds prompts in clear.

## Live tests

The opt-in live suite runs the gateway's core paths against the model and asserts what must hold
whatever the model says (no raw PII upstream, every intact placeholder restored, protocol shape,
fallback, timeouts, disconnects):

```sh
LIVE_OPENAI_COMPAT_BASE_URL=http://localhost:11434/v1 LIVE_MODEL=qwen2.5:1.5b \
  LIVE_TOOL_CHOICE=emulated npm run test:live
```
