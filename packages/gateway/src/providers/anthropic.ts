import { z } from 'zod';
import type { AnthropicProviderConfig } from '../config/index.js';
import {
  makeUsage,
  type ChatChunk,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type FinishReason,
  type Usage,
} from '../domain/index.js';
import { UpstreamError, type UpstreamErrorKind } from '../errors.js';
import {
  parseJson,
  postJson,
  readSse,
  readText,
  summarizeErrorBody,
  type HttpProviderDeps,
} from './http.js';
import type { CallContext, Provider } from './provider.js';
import { TokenCounter, estimatePromptTokens, estimateTokens } from './tokens.js';

export const ANTHROPIC_VERSION = '2023-06-01';

const usageSchema = z.object({
  input_tokens: z.number().int().min(0).nullish(),
  output_tokens: z.number().int().min(0).nullish(),
  cache_creation_input_tokens: z.number().int().min(0).nullish(),
  cache_read_input_tokens: z.number().int().min(0).nullish(),
});
type WireUsage = z.infer<typeof usageSchema>;

const messageSchema = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  stop_reason: z.string().nullish(),
  usage: usageSchema.nullish(),
});

const streamEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message_start'),
    message: z.object({ usage: usageSchema.nullish() }),
  }),
  z.object({
    type: z.literal('content_block_delta'),
    delta: z.object({ type: z.string(), text: z.string().optional() }),
  }),
  z.object({
    type: z.literal('message_delta'),
    delta: z.object({ stop_reason: z.string().nullish() }).nullish(),
    usage: usageSchema.nullish(),
  }),
  z.object({ type: z.literal('message_stop') }),
  z.object({
    type: z.literal('error'),
    error: z.object({ type: z.string(), message: z.string().optional() }).nullish(),
  }),
]);

/** Stream event types the adapter acts on; others (`ping`, block start/stop, future ones) are skipped. */
const HANDLED_EVENTS = new Set([
  'message_start',
  'content_block_delta',
  'message_delta',
  'message_stop',
  'error',
]);

/** Anthropic `error.type` values that can arrive inside a 200 stream, mapped like their statuses. */
const STREAM_ERROR_KINDS: Record<string, UpstreamErrorKind> = {
  overloaded_error: 'server',
  api_error: 'server',
  rate_limit_error: 'rate_limited',
  timeout_error: 'timeout',
  invalid_request_error: 'client',
  authentication_error: 'auth',
  permission_error: 'auth',
  not_found_error: 'not_found',
  request_too_large: 'client',
};

/** Adapter for Anthropic's Messages API, `POST {baseUrl}/v1/messages`. */
export class AnthropicProvider implements Provider {
  readonly id: string;
  private readonly url: string;
  private readonly label: string;

  constructor(
    readonly config: AnthropicProviderConfig,
    readonly apiKey: string,
    readonly deps: HttpProviderDeps,
  ) {
    this.id = config.id;
    this.url = `${config.baseUrl.replace(/\/+$/, '')}/v1/messages`;
    this.label = `anthropic "${config.id}"`;
  }

  async chat(req: ChatRequest, ctx: CallContext): Promise<ChatResponse> {
    const response = await this.post(req, ctx, false);
    const text = await readText(response, ctx.signal, this.label);
    const parsed = messageSchema.safeParse(parseJson(text, this.label, 'response'));
    if (!parsed.success) {
      throw new UpstreamError('server', `${this.label}: response has an unexpected shape`);
    }
    const content = parsed.data.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text ?? '')
      .join('');
    const accumulator = new UsageAccumulator();
    accumulator.add(parsed.data.usage);
    return {
      content,
      finishReason: mapStopReason(parsed.data.stop_reason),
      usage: accumulator.toUsage(req, () => estimateTokens(content)),
    };
  }

  async *chatStream(req: ChatRequest, ctx: CallContext): AsyncGenerator<ChatChunk> {
    const response = await this.post(req, ctx, true);
    // Counted as it streams, not kept: only needed if the upstream reports no output tokens.
    const completion = new TokenCounter();
    let finishReason: FinishReason = 'stop';
    const usage = new UsageAccumulator();
    for await (const sse of readSse(response, ctx.signal, this.label)) {
      // The SSE `event:` name and the payload's `type` are the same; the name avoids parsing
      // events that are skipped anyway.
      if (sse.event !== 'message' && !HANDLED_EVENTS.has(sse.event)) continue;
      const json = parseJson(sse.data, this.label, 'stream event');
      const type = (json as { type?: unknown } | null)?.type;
      if (typeof type !== 'string' || !HANDLED_EVENTS.has(type)) continue;
      const parsed = streamEventSchema.safeParse(json);
      if (!parsed.success) {
        throw new UpstreamError('server', `${this.label}: ${type} event has an unexpected shape`);
      }
      const event = parsed.data;
      switch (event.type) {
        case 'message_start':
          usage.add(event.message.usage);
          break;
        case 'content_block_delta':
          // Only text is surfaced; tool-input and thinking deltas have no place in ChatChunk.
          if (event.delta.type === 'text_delta' && event.delta.text) {
            completion.add(event.delta.text);
            yield { type: 'delta', content: event.delta.text };
          }
          break;
        case 'message_delta':
          if (event.delta?.stop_reason) finishReason = mapStopReason(event.delta.stop_reason);
          usage.add(event.usage);
          break;
        case 'message_stop':
          yield { type: 'done', finishReason, usage: usage.toUsage(req, () => completion.tokens) };
          return;
        case 'error': {
          const errorType = event.error?.type ?? 'unknown';
          const summary = summarizeErrorBody(sse.data, [this.apiKey]);
          throw new UpstreamError(
            STREAM_ERROR_KINDS[errorType] ?? 'server',
            `${this.label}: error event in stream (${summary})`,
          );
        }
      }
    }
    throw new UpstreamError('server', `${this.label}: stream ended before message_stop`);
  }

  private post(req: ChatRequest, ctx: CallContext, stream: boolean): Promise<Response> {
    const { system, messages } = toAnthropicMessages(req.messages);
    return postJson({
      deps: this.deps,
      url: this.url,
      headers: {
        accept: stream ? 'text/event-stream' : 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: {
        model: req.model,
        max_tokens: req.maxTokens ?? this.config.defaultMaxTokens,
        ...(system === undefined ? {} : { system }),
        messages,
        // Anthropic accepts 0..1 where the OpenAI-shaped API accepts 0..2.
        ...(req.temperature === undefined ? {} : { temperature: Math.min(req.temperature, 1) }),
        ...(stream ? { stream: true } : {}),
      },
      signal: ctx.signal,
      label: this.label,
      secrets: [this.apiKey],
    });
  }
}

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Lifts system messages into the top-level `system` field (Anthropic has no system role) and
 * merges consecutive same-role turns, which the Messages API expects to alternate.
 */
export function toAnthropicMessages(messages: readonly ChatMessage[]): {
  system: string | undefined;
  messages: AnthropicMessage[];
} {
  const system: string[] = [];
  const turns: AnthropicMessage[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      system.push(message.content);
      continue;
    }
    const last = turns.at(-1);
    if (last?.role === message.role) {
      last.content = `${last.content}\n\n${message.content}`;
    } else {
      turns.push({ role: message.role, content: message.content });
    }
  }
  return { system: system.length > 0 ? system.join('\n\n') : undefined, messages: turns };
}

function mapStopReason(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'refusal':
      return 'content_filter';
    default:
      // `end_turn`, `stop_sequence`, `tool_use`, `pause_turn` or a future value.
      return 'stop';
  }
}

/**
 * Anthropic reports input tokens in `message_start` (split into uncached, cache-write and
 * cache-read counts) and a cumulative output count in `message_delta`; later values win.
 */
class UsageAccumulator {
  private input: number | undefined;
  private cacheWrite = 0;
  private cacheRead = 0;
  private output: number | undefined;

  add(usage: WireUsage | null | undefined): void {
    if (!usage) return;
    if (typeof usage.input_tokens === 'number') this.input = usage.input_tokens;
    if (typeof usage.cache_creation_input_tokens === 'number') {
      this.cacheWrite = usage.cache_creation_input_tokens;
    }
    if (typeof usage.cache_read_input_tokens === 'number') {
      this.cacheRead = usage.cache_read_input_tokens;
    }
    if (typeof usage.output_tokens === 'number') this.output = usage.output_tokens;
  }

  /** `estimatedCompletion` is consulted only when the upstream reported no output tokens. */
  toUsage(req: ChatRequest, estimatedCompletion: () => number): Usage {
    const prompt =
      this.input === undefined
        ? estimatePromptTokens(req.messages)
        : this.input + this.cacheWrite + this.cacheRead;
    return makeUsage(prompt, this.output ?? estimatedCompletion());
  }
}
