import { z } from 'zod';
import type { AnthropicProviderConfig } from '../config/index.js';
import {
  makeUsage,
  type ChatChunk,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type FinishReason,
  type ToolCall,
  type ToolDefinition,
  type Usage,
} from '../domain/index.js';
import { GatewayError, UpstreamError, type UpstreamErrorKind } from '../errors.js';
import {
  parseJson,
  postJson,
  readSse,
  readText,
  summarizeErrorBody,
  type HttpProviderDeps,
} from './http.js';
import type { CallContext, Provider } from './provider.js';
import { CompletionCounter, estimateCompletionTokens, estimatePromptTokens } from './tokens.js';

export const ANTHROPIC_VERSION = '2023-06-01';

const usageSchema = z.object({
  input_tokens: z.number().int().min(0).nullish(),
  output_tokens: z.number().int().min(0).nullish(),
  cache_creation_input_tokens: z.number().int().min(0).nullish(),
  cache_read_input_tokens: z.number().int().min(0).nullish(),
});
type WireUsage = z.infer<typeof usageSchema>;

const messageSchema = z.object({
  content: z.array(
    z.object({
      type: z.string(),
      text: z.string().optional(),
      id: z.string().optional(),
      name: z.string().optional(),
      input: z.unknown().optional(),
    }),
  ),
  stop_reason: z.string().nullish(),
  usage: usageSchema.nullish(),
});

const blockIndex = z.number().int().min(0).optional();

const streamEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message_start'),
    message: z.object({ usage: usageSchema.nullish() }),
  }),
  z.object({
    type: z.literal('content_block_start'),
    index: blockIndex,
    content_block: z.object({
      type: z.string(),
      id: z.string().optional(),
      name: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('content_block_delta'),
    index: blockIndex,
    delta: z.object({
      type: z.string(),
      text: z.string().optional(),
      partial_json: z.string().optional(),
    }),
  }),
  z.object({ type: z.literal('content_block_stop'), index: blockIndex }),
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

/** Stream event types the adapter acts on; others (`ping`, future ones) are skipped. */
const HANDLED_EVENTS = new Set([
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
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

/** Arguments of a call without parameters: Anthropic streams no input for it. */
const EMPTY_ARGUMENTS = '{}';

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
    let content = '';
    const toolCalls: ToolCall[] = [];
    for (const block of parsed.data.content) {
      if (block.type === 'text') content += block.text ?? '';
      if (block.type !== 'tool_use') continue;
      if (!block.id || !block.name) {
        throw new UpstreamError('server', `${this.label}: tool_use block without id or name`);
      }
      toolCalls.push({
        id: block.id,
        name: block.name,
        arguments: JSON.stringify(block.input ?? {}),
      });
    }
    const accumulator = new UsageAccumulator();
    accumulator.add(parsed.data.usage);
    return {
      content,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      finishReason: mapStopReason(parsed.data.stop_reason),
      usage: accumulator.toUsage(req, () => estimateCompletionTokens({ content, toolCalls })),
    };
  }

  /**
   * Text deltas become `delta` chunks; each `tool_use` content block becomes a tool call whose
   * index counts tool blocks only (Anthropic's block index also counts text and thinking
   * blocks), with id and name from `content_block_start` and the `input_json_delta` fragments
   * as arguments. A tool block that streams no input is closed with `{}`, matching the
   * non-streamed `input: {}`.
   */
  async *chatStream(req: ChatRequest, ctx: CallContext): AsyncGenerator<ChatChunk> {
    const response = await this.post(req, ctx, true);
    // Counted as it streams, not kept: only needed if the upstream reports no output tokens.
    const completion = new CompletionCounter();
    let finishReason: FinishReason = 'stop';
    const usage = new UsageAccumulator();
    /** Anthropic content-block index → tool-call index, and whether input was streamed. */
    const toolBlocks = new Map<number, { index: number; hasInput: boolean }>();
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
        case 'content_block_start': {
          const block = event.content_block;
          if (block.type !== 'tool_use') break;
          if (
            event.index === undefined ||
            !block.id ||
            !block.name ||
            toolBlocks.has(event.index)
          ) {
            throw new UpstreamError(
              'server',
              `${this.label}: tool_use block without index, id or name, or with a repeated index`,
            );
          }
          const index = toolBlocks.size;
          toolBlocks.set(event.index, { index, hasInput: false });
          const delta = {
            type: 'tool_call_delta',
            index,
            id: block.id,
            name: block.name,
            argumentsDelta: '',
          } as const;
          completion.addToolCall(delta);
          yield delta;
          break;
        }
        case 'content_block_delta':
          if (event.delta.type === 'text_delta' && event.delta.text) {
            completion.addText(event.delta.text);
            yield { type: 'delta', content: event.delta.text };
          } else if (event.delta.type === 'input_json_delta') {
            const block = event.index === undefined ? undefined : toolBlocks.get(event.index);
            if (!block) {
              throw new UpstreamError(
                'server',
                `${this.label}: input_json_delta outside a tool_use block`,
              );
            }
            const fragment = event.delta.partial_json ?? '';
            if (fragment.length === 0) break;
            block.hasInput = true;
            const delta = {
              type: 'tool_call_delta',
              index: block.index,
              argumentsDelta: fragment,
            } as const;
            completion.addToolCall(delta);
            yield delta;
          }
          // Thinking and signature deltas have no place in ChatChunk.
          break;
        case 'content_block_stop': {
          const block = event.index === undefined ? undefined : toolBlocks.get(event.index);
          if (block && !block.hasInput) {
            block.hasInput = true;
            const delta = {
              type: 'tool_call_delta',
              index: block.index,
              argumentsDelta: EMPTY_ARGUMENTS,
            } as const;
            completion.addToolCall(delta);
            yield delta;
          }
          break;
        }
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
    // Translated before the call: a request Anthropic cannot represent never goes out.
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
        ...toAnthropicTools(req),
        ...(stream ? { stream: true } : {}),
      },
      signal: ctx.signal,
      label: this.label,
      secrets: [this.apiKey],
    });
  }
}

export type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content?: string };

export interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicBlock[];
}

/**
 * Translates the conversation to the Messages API, which has no system or tool role and expects
 * user and assistant turns to alternate:
 *
 * - System messages are lifted into the top-level `system` field.
 * - Assistant tool calls become `tool_use` blocks after the message's text, their arguments
 *   parsed into the `input` object.
 * - Tool results become `tool_result` blocks in a user turn; consecutive results share one turn,
 *   and user text that follows them joins that turn after the results, as Anthropic requires.
 * - Consecutive same-role turns are merged. A turn of text only is sent as one string (texts
 *   joined by a blank line), as before tool support; otherwise as blocks, adjacent texts joined
 *   the same way and empty texts dropped (Anthropic rejects empty text blocks).
 */
export function toAnthropicMessages(messages: readonly ChatMessage[]): {
  system: string | undefined;
  messages: AnthropicMessage[];
} {
  const system: string[] = [];
  const turns: { role: 'user' | 'assistant'; blocks: AnthropicBlock[] }[] = [];
  const append = (role: 'user' | 'assistant', blocks: AnthropicBlock[]): void => {
    const last = turns.at(-1);
    if (last?.role === role) last.blocks.push(...blocks);
    else turns.push({ role, blocks });
  };
  for (const message of messages) {
    switch (message.role) {
      case 'system':
        system.push(message.content);
        break;
      case 'user':
        append('user', [{ type: 'text', text: message.content }]);
        break;
      case 'assistant': {
        const calls = (message.toolCalls ?? []).map((call): AnthropicBlock => ({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: parseInput(call.arguments),
        }));
        const text: AnthropicBlock[] =
          calls.length === 0 || message.content !== ''
            ? [{ type: 'text', text: message.content }]
            : [];
        append('assistant', [...text, ...calls]);
        break;
      }
      case 'tool':
        append('user', [
          {
            type: 'tool_result',
            tool_use_id: message.toolCallId,
            ...(message.content === '' ? {} : { content: message.content }),
          },
        ]);
        break;
    }
  }
  return {
    system: system.length > 0 ? system.join('\n\n') : undefined,
    messages: turns.map(({ role, blocks }) => ({ role, content: toContent(blocks) })),
  };
}

function toContent(blocks: readonly AnthropicBlock[]): string | AnthropicBlock[] {
  if (blocks.every((block) => block.type === 'text')) {
    return blocks.map((block) => block.text).join('\n\n');
  }
  const merged: AnthropicBlock[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text === '') continue;
    const last = merged.at(-1);
    if (block.type === 'text' && last?.type === 'text') last.text = `${last.text}\n\n${block.text}`;
    else merged.push(block.type === 'text' ? { ...block } : block);
  }
  return merged;
}

/**
 * Anthropic takes arguments as an object. The edge validates that history arguments are a JSON
 * object, so this only fails for a request that bypassed it; it fails before any upstream call.
 */
function parseInput(args: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(args);
  } catch {
    value = undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new GatewayError(
      'validation_failed',
      'Invalid request body: tool call arguments must be a JSON object.',
    );
  }
  return value as Record<string, unknown>;
}

function inputSchema(parameters: ToolDefinition['parameters']): Record<string, unknown> {
  if (parameters === undefined) return { type: 'object', properties: {} };
  return 'type' in parameters ? parameters : { type: 'object', ...parameters };
}

/**
 * `tools`, `tool_choice` and parallel-call control in Anthropic's shape. `strict` has no
 * counterpart in the stable Messages API and is not sent.
 */
function toAnthropicTools(req: ChatRequest): Record<string, unknown> {
  if (!req.tools) return {};
  const tools = req.tools.map((tool) => ({
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    input_schema: inputSchema(tool.parameters),
  }));
  const choice = req.toolChoice;
  if (choice === 'none') return { tools, tool_choice: { type: 'none' } };
  const noParallel = req.parallelToolCalls === false;
  if (choice === undefined && !noParallel) return { tools };
  const base =
    choice === undefined || choice === 'auto'
      ? { type: 'auto' }
      : choice === 'required'
        ? { type: 'any' }
        : { type: 'tool', name: choice.name };
  return {
    tools,
    tool_choice: noParallel ? { ...base, disable_parallel_tool_use: true } : base,
  };
}

function mapStopReason(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'refusal':
      return 'content_filter';
    case 'tool_use':
      return 'tool_calls';
    default:
      // `end_turn`, `stop_sequence`, `pause_turn` or a future value.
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
        ? estimatePromptTokens(req.messages, req.tools)
        : this.input + this.cacheWrite + this.cacheRead;
    return makeUsage(prompt, this.output ?? estimatedCompletion());
  }
}
