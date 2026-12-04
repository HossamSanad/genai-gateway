# Tool calling

A minimal agent loop with `@genai-gateway/sdk`: the script offers two tools (`get_time`, and
`lookup_order`, keyed by e-mail address), runs the calls the model asks for, sends the results
back and stops when the model answers in text. The SDK has no agent loop of its own on purpose:
this one is a few dozen lines. No provider API keys are needed: the example config serves
everything from the deterministic mock provider.

```sh
# from the repository root
npm ci && npm run build
GATEWAY_CONFIG=gateway.config.example.yaml npm start      # terminal 1
node examples/tool-calling/index.mjs                       # terminal 2
```

`GATEWAY_URL` (default `http://localhost:8080`) and `GATEWAY_API_KEY` (default: the example
config's demo key) point it elsewhere.

## Output

Captured from a real run; the time differs per run.

```text
User: Where is my order, and what time is it? My e-mail is jane.doe@example.com. call:lookup_order email=jane.doe@example.com call:get_time

Turn 1: finish_reason=tool_calls usage={"prompt_tokens":138,"completion_tokens":23,"total_tokens":161}
  model called lookup_order({"email":"jane.doe@example.com"})
  tool lookup_order received {"email":"jane.doe@example.com"}
  model called get_time({})
  tool get_time received {}

Turn 2: finish_reason=stop usage={"prompt_tokens":240,"completion_tokens":71,"total_tokens":311}
Answer: This is a deterministic mock response from mock-1. Tool results: {"email":"jane.doe@example.com","orders":[{"id":"A-1042","status":"shipped"}]} | {"utc":"2026-12-04T04:47"}
```

What happens on the way:

- The mock provider stands in for a model. It calls a tool when the last user message contains
  `call:<name>`, takes arguments from `name=value` pairs, and answers a tool result by quoting it
  (the full rule is in `packages/gateway/src/providers/mock.ts`). A real model decides on its own;
  the loop is the same.
- PII masking is on for the demo tenant. The provider never sees `jane.doe@example.com`: the
  prompt, the arguments the model writes and the tool result all carry a placeholder such as
  `<EMAIL_1_3f9a2c7e>`. The gateway restores it in the streamed arguments, so `lookup_order`
  receives the real address, and in the final answer.
- Each turn is streamed; `collect()` assembles every call's argument fragments. The mock splits
  arguments into 7-character fragments, so the placeholder arrives split across several of them
  and the gateway holds back only the part that could still become a placeholder.
- Usage includes the tool definitions and, in turn 2, the earlier calls and their results; it is
  computed on the masked text the provider saw.
- `parseToolArguments` returns a result instead of throwing: models do write invalid JSON, and
  the loop reports that back to the model as the tool's result instead of crashing. Calls are
  only executed when the finish reason is `tool_calls`.
