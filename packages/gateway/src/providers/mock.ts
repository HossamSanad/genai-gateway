import { UpstreamError, type UpstreamErrorKind } from '../errors.js';
import type { MockProviderConfig } from '../config/index.js';
import {
  makeUsage,
  sleep,
  type ChatChunk,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type Clock,
  type FinishReason,
  type RandomSource,
} from '../domain/index.js';
import type { CallContext, Provider } from './provider.js';

const TOKEN = /[A-Za-z0-9]+|[^\sA-Za-z0-9]/g;
const SEGMENT = /\s*\S+/g;

/** Deterministic token estimate: each alphanumeric run and each other non-space char is a token. */
export function estimateTokens(text: string): number {
  return text.match(TOKEN)?.length ?? 0;
}

/** Content tokens plus one per message for the role. */
export function estimatePromptTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(message.content) + 1, 0);
}

const FAILURE_STATUS: Partial<Record<UpstreamErrorKind, number>> = {
  rate_limited: 429,
  server: 500,
  client: 400,
};

export interface MockProviderDeps {
  clock: Clock;
  random: RandomSource;
}

/**
 * A provider with no network: the reply is derived from the last user message, token usage uses
 * a deterministic estimate, and latency and failures are configurable so resilience behaviour can
 * be demonstrated and tested without real upstreams.
 */
export class MockProvider implements Provider {
  readonly id: string;

  constructor(
    private readonly config: MockProviderConfig,
    private readonly deps: MockProviderDeps,
  ) {
    this.id = config.id;
  }

  async chat(req: ChatRequest, ctx: CallContext): Promise<ChatResponse> {
    await this.beforeCall(ctx.signal);
    const { segments, finishReason } = this.generate(req);
    const content = segments.join('');
    return {
      content,
      finishReason,
      usage: makeUsage(estimatePromptTokens(req.messages), estimateTokens(content)),
    };
  }

  async *chatStream(req: ChatRequest, ctx: CallContext): AsyncIterable<ChatChunk> {
    await this.beforeCall(ctx.signal);
    const { segments, finishReason } = this.generate(req);
    let completionTokens = 0;
    for (const [index, segment] of segments.entries()) {
      if (index > 0) await sleep(this.deps.clock, this.config.chunkDelayMs, ctx.signal);
      throwIfAborted(ctx.signal);
      if (index === this.config.streamFailAfterChunks) {
        throw this.injectedFailure();
      }
      completionTokens += estimateTokens(segment);
      yield { type: 'delta', content: segment };
    }
    yield {
      type: 'done',
      finishReason,
      usage: makeUsage(estimatePromptTokens(req.messages), completionTokens),
    };
  }

  private async beforeCall(signal: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await sleep(this.deps.clock, this.config.latencyMs, signal);
    if (this.config.failRate > 0 && this.deps.random() < this.config.failRate) {
      throw this.injectedFailure();
    }
  }

  private injectedFailure(): UpstreamError {
    const kind = this.config.failWith;
    const status = FAILURE_STATUS[kind];
    return new UpstreamError(kind, `mock provider "${this.id}": injected ${kind} failure`, {
      ...(status === undefined ? {} : { status }),
      ...(kind === 'rate_limited' ? { retryAfterMs: 1000 } : {}),
    });
  }

  private generate(req: ChatRequest): { segments: string[]; finishReason: FinishReason } {
    const lastUser = req.messages.findLast((message) => message.role === 'user');
    const echo = lastUser?.content.trim() ?? '';
    const said = echo.length > 0 ? echo : '(no user message)';
    const text = `This is a deterministic mock response from ${req.model}. You said: ${said}`;
    // Word-sized segments; every segment except the first keeps its leading whitespace so the
    // concatenation of the streamed deltas is exactly the non-streamed content.
    const all = text.match(SEGMENT) ?? [];
    if (req.maxTokens === undefined) {
      return { segments: all, finishReason: 'stop' };
    }
    const segments: string[] = [];
    let tokens = 0;
    for (const segment of all) {
      const cost = estimateTokens(segment);
      if (tokens + cost > req.maxTokens) {
        return { segments, finishReason: 'length' };
      }
      tokens += cost;
      segments.push(segment);
    }
    return { segments, finishReason: 'stop' };
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason as Error;
  }
}
