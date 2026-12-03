import type { ChatChunk, ChatRequest, ChatResponse } from '../domain/index.js';

export interface CallContext {
  /** Aborts on client disconnect or attempt timeout; adapters must pass it to `fetch`. */
  signal: AbortSignal;
  requestId: string;
}

/**
 * A provider adapter translates domain requests to an upstream API and back. Failures are thrown
 * as `UpstreamError`; an abort via `ctx.signal` may surface as the signal's reason.
 */
export interface Provider {
  readonly id: string;
  chat(req: ChatRequest, ctx: CallContext): Promise<ChatResponse>;
  /** Yields zero or more `delta` chunks followed by exactly one `done` chunk. */
  chatStream(req: ChatRequest, ctx: CallContext): AsyncIterable<ChatChunk>;
}
