import type { OpenAiCompatibleProviderConfig } from '../config/index.js';
import type { ChatChunk, ChatRequest, ChatResponse } from '../domain/index.js';
import type { CallContext, Provider } from './provider.js';

export interface HttpProviderDeps {
  /** Injected so adapter tests can target local fake upstream servers. */
  fetch: typeof globalThis.fetch;
}

// HANDOFF(providers): implement `POST {baseUrl}/chat/completions` with native fetch: wire-format
// translation, `stream_options.include_usage`, SSE parsing, `retry-after` parsing, and mapping
// failures to UpstreamError (see upstreamKindForStatus in errors.ts). Never include upstream
// response bodies in error messages that could carry prompt content.
export class OpenAiCompatibleProvider implements Provider {
  readonly id: string;

  constructor(
    readonly config: OpenAiCompatibleProviderConfig,
    readonly apiKey: string | undefined,
    readonly deps: HttpProviderDeps,
  ) {
    this.id = config.id;
  }

  chat(_req: ChatRequest, _ctx: CallContext): Promise<ChatResponse> {
    return Promise.reject(notImplemented(this.id));
  }

  chatStream(_req: ChatRequest, _ctx: CallContext): AsyncIterable<ChatChunk> {
    const id = this.id;
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(notImplemented(id)),
      }),
    };
  }
}

function notImplemented(id: string): Error {
  return new Error(`openai-compatible provider "${id}" is not implemented yet`);
}
