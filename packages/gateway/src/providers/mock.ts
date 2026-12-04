import { UpstreamError, type UpstreamErrorKind } from '../errors.js';
import type { MockProviderConfig } from '../config/index.js';
import {
  makeUsage,
  sleep,
  type ChatChunk,
  type ChatRequest,
  type ChatResponse,
  type Clock,
  type FinishReason,
  type RandomSource,
} from '../domain/index.js';
import type { CallContext, Provider } from './provider.js';
import { TokenCounter, estimatePromptTokens, estimateTokens } from './tokens.js';

const SEGMENT = /\s*\S+/g;

const FAILURE_STATUS: Partial<Record<UpstreamErrorKind, number>> = {
  rate_limited: 429,
  server: 500,
  auth: 401,
  not_found: 404,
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
    const completion = new TokenCounter();
    for (const [index, segment] of segments.entries()) {
      if (index > 0) await sleep(this.deps.clock, this.config.chunkDelayMs, ctx.signal);
      throwIfAborted(ctx.signal);
      if (index === this.config.streamFailAfterChunks) {
        throw this.injectedFailure();
      }
      completion.add(segment);
      yield { type: 'delta', content: segment };
    }
    yield {
      type: 'done',
      finishReason,
      usage: makeUsage(estimatePromptTokens(req.messages), completion.tokens),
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
