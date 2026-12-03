import type { AnthropicProviderConfig } from '../config/index.js';
import type { ChatChunk, ChatRequest, ChatResponse } from '../domain/index.js';
import type { HttpProviderDeps } from './openai-compatible.js';
import type { CallContext, Provider } from './provider.js';

// HANDOFF(providers): implement `POST {baseUrl}/v1/messages` with native fetch: lift system
// messages into the top-level `system` field, map stop reasons to FinishReason, parse Anthropic's
// SSE event types, parse `retry-after`, and map failures to UpstreamError.
export class AnthropicProvider implements Provider {
  readonly id: string;

  constructor(
    readonly config: AnthropicProviderConfig,
    readonly apiKey: string,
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
  return new Error(`anthropic provider "${id}" is not implemented yet`);
}
