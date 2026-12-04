# 0006. PII masking with per-request tokenised placeholders and minimal stream hold-back

Status: Accepted

## Context

Tenants may not want e-mail addresses, phone numbers, IBANs and card numbers sent to a model
provider, but the user should still see their own values in the answer. Placeholders must be
restored in the output, including when a placeholder arrives split across streamed chunks, and
restoration must never turn text the user (or the model) wrote into someone's real value.

## Decision

`MaskingModule` (`pipeline/masking.ts`, detectors in `pipeline/pii.ts`):

- Each distinct value is replaced by `<ENTITY_n_token>`, for example `<EMAIL_1_3f9a2c7e>`, where
  `token` is 32 random bits chosen per request and re-drawn until it occurs nowhere in the
  request. The same value maps to the same placeholder across the request's messages.
- The mapping lives only in the request's pipeline state; values are never logged, and only
  `gateway_pii_masked_total{entity}` is recorded.
- Only placeholders carrying the request's token are restored. User text that looks like a
  placeholder (`<EMAIL_1>`, or one copied from another request) round-trips unchanged; a
  placeholder mangled by the model reaches the client as the placeholder, never as another value.
- Streaming (`StreamUnmasker`): the unmasker holds back exactly the longest suffix of the
  received text that is a proper prefix of one of this request's placeholders, and emits the rest
  at once. Placeholders contain `<` only at position 0, so no placeholder can straddle the cut;
  the hold-back is shorter than the longest placeholder. When nothing was masked, the stream
  passes through untouched.
- Detectors are linear-time by construction (no ambiguous repetition, validation in code with
  bounded work); a test feeds 200 kB adversarial inputs per detector.

## Consequences

- The provider sees placeholders; the client sees its own values. Measured cost on this
  machine: 0.03 to 0.23 ms added at the median (about 30 µs of CPU per request) for a 600-character prompt with two PII values, and no measurable change to streamed time to first token
  ([performance.md](../performance.md)).
- Cost: rule-based detection. Names, postal addresses, national identifiers and anything outside
  the four entity types pass through unmasked. Detection trades recall for precision: bare
  digit runs without `+` or `0` are never phones (`5551234567` is missed), and space-separated
  numbers after a phone may be absorbed into it.
- Cost: the model loses information. Answers that depend on the value (for example "which domain
  is this e-mail at?") degrade.
- Cost: a model that rewrites a placeholder (changes case, drops the token) leaves the
  placeholder in the output.

## Alternatives rejected

- Fixed placeholders such as `<EMAIL_1>`: a user, or a value copied from another request, could
  make the gateway "restore" a value into text where it was never typed.
- Escaping user text that looks like a placeholder: also sound, but changes what the model sees.
- Holding back a fixed number of characters in streams: either too short (splits a
  placeholder) or delays every token needlessly; the prefix-based hold-back is both safe and
  minimal.
- Model-based PII detection: a network call and a model dependency on every request; out of
  scope (see the non-goals in `architecture.md`).
