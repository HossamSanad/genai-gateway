# 0007. Content filter after masking, with a bounded streaming scan window

Status: Accepted

## Context

Operators configure regular-expression rules that block or flag content on the way to and from
the provider. Two questions follow: in which order relative to masking, and how to evaluate a
stream without rescanning an ever-growing buffer or delivering a blocked phrase before it is
complete.

## Decision

`ContentFilterModule` (`pipeline/content-filter.ts`), configured order
`templating → masking → contentFilter` (`container.ts`); the output stage runs in reverse:

- Inbound, the filter runs after masking; outbound, before unmasking. Both stages therefore
  evaluate exactly what crosses the provider boundary (placeholders, never raw PII), so no raw
  value reaches a rule, its metric or its log line. Restored values were the user's own input and
  are not re-filtered.
- Rules run in configured order: matching `flag` rules record
  `gateway_content_filter_total{rule,action,stage}`; the first matching `block` rule records it
  and fails the request with `content_filtered`. The matched text never reaches logs, metrics or
  the client.
- Streaming output: text is delivered only once it is `holdBackChars` (default 32) characters
  behind the newest received character, and each chunk is evaluated against a tail window of
  `scanWindowChars` (default 1024) plus 64 characters of context. On a block match the text
  before the match is delivered, nothing from the match on, and the stream ends with
  `finish_reason: content_filter`.

## Consequences

- Per-chunk cost is bounded by the window size, not the length of the output.
- A blocked match of up to `holdBackChars + 1` characters is never partially delivered; one of
  up to `scanWindowChars` characters is always detected.
- Cost: latency. Every streamed character is delayed until 32 more characters have arrived.
  Measured on this machine with 4-character chunks every 20 ms, time to first token rose from
  about 52 ms to about 216 ms; with 27-character chunks the per-chunk delay was about 42 ms
  ([performance.md](../performance.md#streaming)). The cost scales with how slowly the model emits
  characters.
- Cost: rules aimed at raw PII (an e-mail domain, a card prefix) only fire for tenants with
  masking switched off. PII is masking's job.
- Cost: matches longer than the hold-back may be partly delivered before the block, and matches
  longer than the window may be missed in streams; assertions after the match (`\b`, `$`,
  lookahead) are evaluated against the text received so far.
- Cost: patterns are operator-supplied JavaScript regular expressions with no complexity check;
  a catastrophic pattern is an operator-introduced denial-of-service risk (input is capped by
  the body limit).

## Alternatives rejected

- Filter before masking: rules and their logs would see raw PII.
- Rescanning the full accumulated output on every chunk: quadratic in output length.
- Buffering the whole stream before filtering: removes streaming.
- Inline regex flags such as `(?i)`: JavaScript has none; `flags` is a separate, validated field.
