# 0002. Provider-neutral domain model behind an OpenAI-compatible edge

Status: Accepted. The cost "tools are rejected by validation" is superseded by
[0018](0018-tool-calling.md).

## Context

Clients should not depend on which provider serves a request, and the gateway's policy code
(pipeline, routing, limits) should not depend on any provider's wire format. Most client
libraries and tools already speak the OpenAI chat-completions format.

## Decision

- The public API is OpenAI-compatible (`POST /v1/chat/completions`, `GET /v1/models`), validated
  strictly with zod (`routes/openai-format.ts`): unknown keys are rejected at every level. The
  `model` field is a gateway alias from config, never a raw provider model id.
- Routes translate the wire format to a small provider-neutral domain model
  (`domain/types.ts`: `ChatRequest`, `ChatResponse`, `ChatChunk`, `Usage`, `FinishReason`).
  Pipeline modules, the router and the limiters work only on these types.
- Adapters translate the domain model to and from each provider's format. Nothing outside
  `providers/` knows an upstream wire format.
- Gateway-specific concepts appear as an extension (`template`) or as response headers
  (`x-gateway-provider`, `x-gateway-upstream-model`, `x-gateway-attempts`), not as changes to the
  OpenAI shapes.

## Consequences

- Existing OpenAI clients work by changing the base URL and key; switching or falling back
  between providers is invisible to them (the response `model` is the alias).
- A new provider is one adapter; policy code is untouched.
- Cost: the domain model is the lowest common denominator. Roles are `system`, `user` and
  `assistant` with string content only; `n`, `top_p`, tools, response formats, logprobs and
  multimodal input are rejected by validation rather than passed through.
- Cost: strict validation means a client sending a newer OpenAI parameter gets
  `400 validation_failed` instead of having it silently ignored. That is deliberate (no
  surprising partial behaviour) but needs a gateway change for each parameter adopted.

## Alternatives rejected

- Passing provider-native payloads through: couples clients to providers and makes masking,
  filtering and quota accounting provider-specific.
- A gateway-specific API: every client would need a custom SDK.
