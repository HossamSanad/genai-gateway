import type { ContentFilterRule } from '../config/index.js';
import type { ChatChunk, ChatRequest, ChatResponse } from '../domain/index.js';
import type { Logger, Metrics } from '../observability/index.js';
import type { PipelineContext, PipelineModule } from './pipeline.js';

export interface ContentFilterDeps {
  metrics: Metrics;
  logger: Logger;
}

// HANDOFF(pipeline): implement rule-based filtering. Compile `rules` once in the constructor
// (`new RegExp(rule.pattern, rule.flags)`, already validated at config load). `block` throws
// GatewayError('content_filtered'); `flag` only counts. Both record
// metrics.countContentFilter({ rule, action, stage }) and log the rule id, never the matched text.
// onStream evaluates the accumulated output and ends the stream with
// `finish_reason: 'content_filter'`. Phase 1 passes everything through unchanged.
export class ContentFilterModule implements PipelineModule {
  readonly name = 'contentFilter';

  constructor(
    readonly rules: readonly ContentFilterRule[],
    readonly deps: ContentFilterDeps,
  ) {}

  onRequest(req: ChatRequest, _ctx: PipelineContext): ChatRequest {
    return req;
  }

  onResponse(res: ChatResponse, _ctx: PipelineContext): ChatResponse {
    return res;
  }

  onStream(chunks: AsyncIterable<ChatChunk>, _ctx: PipelineContext): AsyncIterable<ChatChunk> {
    return chunks;
  }
}
