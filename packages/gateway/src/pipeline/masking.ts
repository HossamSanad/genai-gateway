import type { ChatChunk, ChatRequest, ChatResponse } from '../domain/index.js';
import type { Metrics } from '../observability/index.js';
import type { PipelineContext, PipelineModule } from './pipeline.js';

// HANDOFF(pipeline): implement PII masking. onRequest replaces e-mail addresses, phone numbers,
// IBANs (mod-97) and card numbers (Luhn) with stable placeholders such as <EMAIL_1>, keeping the
// mapping in ctx.state and counting via metrics.countPiiMasked; onResponse restores them; onStream
// restores them across chunk boundaries, holding back a possible partial placeholder.
// Phase 1 passes everything through unchanged.
export class MaskingModule implements PipelineModule {
  readonly name = 'masking';

  constructor(readonly metrics: Metrics) {}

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
