# Quickstart

Lists the models the key may use, then makes a non-streamed, a streamed and a templated chat
completion with `@genai-gateway/sdk`. No provider API keys are needed: the example config serves
everything from the deterministic mock provider.

```sh
# from the repository root
npm ci && npm run build
GATEWAY_CONFIG=gateway.config.example.yaml npm start      # terminal 1
node examples/quickstart/index.mjs                         # terminal 2
```

`GATEWAY_URL` (default `http://localhost:8080`) and `GATEWAY_API_KEY` (default: the example
config's demo key) point it elsewhere.

## Output

Captured from a real run; request ids differ per run.

```text
Models: default, resilient

Completion: This is a deterministic mock response from mock-1. You said: What does an LLM gateway do?
  finish_reason=stop usage={"prompt_tokens":13,"completion_tokens":21,"total_tokens":34}
  served by mock/mock-1 in 1 upstream attempt(s); rate limit 59/60 left; request 7a0ef984-1025-4c09-bd63-4fdbbb604a62

Stream: This is a deterministic mock response from mock-1. You said: Stream this sentence back to me.
  usage={"prompt_tokens":8,"completion_tokens":21,"total_tokens":29}

Template (summarize): This is a deterministic mock response from mock-1. You said: Gateways centralise auth, limits and routing.
  finish_reason=stop
```

The mock echoes the last user message; with the `summarize` template the gateway builds the
messages from its config, so the client only sends `{ id, variables }`.
