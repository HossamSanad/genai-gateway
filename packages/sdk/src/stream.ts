import type { Call } from './call.js';
import { abortable } from './clock.js';
import { parseEnvelope, parseJson, toApiError, type ErrorContext } from './envelope.js';
import { GatewayConnectionError, GatewayError, GatewayProtocolError } from './errors.js';
import { SseParser } from './sse.js';
import type { ChatCompletionChunk, FinishReason, Usage } from './types.js';

/** A tool call assembled from its streamed fragments. */
export interface CollectedToolCall {
  id: string;
  name: string;
  /** The concatenated argument fragments: JSON text as the model wrote it. */
  arguments: string;
}

/** A streamed completion collected into one result. */
export interface CollectedCompletion {
  id: string;
  model: string;
  created: number;
  text: string;
  /**
   * The tool calls in index order; empty when there are none. Execute them only when
   * `finishReason` is `tool_calls`: with `length` or `content_filter` the last call may be cut off.
   */
  toolCalls: CollectedToolCall[];
  finishReason: FinishReason;
  usage: Usage;
}

const noop = (): void => undefined;

function isChunk(value: unknown): value is ChatCompletionChunk {
  if (typeof value !== 'object' || value === null) return false;
  const chunk = value as Partial<Record<keyof ChatCompletionChunk, unknown>>;
  return chunk.object === 'chat.completion.chunk' && Array.isArray(chunk.choices);
}

/**
 * A streamed chat completion. Iterate it once with `for await`, or `collect()` it. Leaving the
 * loop early (break, return, throw) or calling `abort()` cancels the HTTP request and releases
 * the connection; the gateway then aborts its upstream call.
 *
 * The iterator throws a `GatewayApiError` (`inStream: true`) when the gateway reports an error
 * mid-stream, and a `GatewayProtocolError` when the stream ends without `[DONE]`: a stream is
 * never silently truncated.
 */
export class ChatCompletionStream implements AsyncIterable<ChatCompletionChunk> {
  readonly #body: ReadableStream<Uint8Array>;
  readonly #call: Call;
  readonly #errorContext: () => ErrorContext;
  #consumed = false;

  /** @internal Created by the client. */
  constructor(body: ReadableStream<Uint8Array>, call: Call, errorContext: () => ErrorContext) {
    this.#body = body;
    this.#call = call;
    this.#errorContext = errorContext;
  }

  [Symbol.asyncIterator](): AsyncIterator<ChatCompletionChunk> {
    if (this.#consumed) {
      throw new GatewayError('A chat completion stream can be consumed only once.');
    }
    this.#consumed = true;
    return this.#chunks();
  }

  /**
   * Cancels the request. A pending or later read throws `GatewayAbortError` with `reason` as its
   * cause. Does nothing once the stream has ended.
   */
  abort(reason?: unknown): void {
    this.#call.abort('user', reason);
    if (!this.#consumed) {
      this.#consumed = true;
      this.#release();
    }
  }

  /**
   * Reads the whole stream: the concatenated text of choice 0, its tool calls assembled from
   * their fragments, its finish reason and usage.
   */
  async collect(): Promise<CollectedCompletion> {
    let last: ChatCompletionChunk | undefined;
    let text = '';
    const calls = new Map<number, Partial<CollectedToolCall> & { arguments: string }>();
    let finishReason: FinishReason | undefined;
    let usage: Usage | undefined;
    for await (const chunk of this) {
      last = chunk;
      for (const choice of chunk.choices) {
        if (choice.index !== 0) continue;
        text += choice.delta.content ?? '';
        for (const fragment of choice.delta.tool_calls ?? []) {
          const call = calls.get(fragment.index) ?? { arguments: '' };
          call.id ??= fragment.id;
          call.name ??= fragment.function.name;
          call.arguments += fragment.function.arguments;
          calls.set(fragment.index, call);
        }
        finishReason = choice.finish_reason ?? finishReason;
      }
      usage = chunk.usage ?? usage;
    }
    if (!last || finishReason === undefined || usage === undefined) {
      throw new GatewayProtocolError('The stream completed without a finish reason and usage.');
    }
    const toolCalls = [...calls]
      .sort(([a], [b]) => a - b)
      .map(([, call]): CollectedToolCall => {
        if (call.id === undefined || call.name === undefined) {
          throw new GatewayProtocolError('The stream carried a tool call without an id or name.');
        }
        return { id: call.id, name: call.name, arguments: call.arguments };
      });
    const { id, model, created } = last;
    return { id, model, created, text, toolCalls, finishReason, usage };
  }

  async *#chunks(): AsyncGenerator<ChatCompletionChunk, void, undefined> {
    const reader = this.#body.getReader();
    const parser = new SseParser();
    try {
      for (;;) {
        const result = await this.#read(reader);
        const events = result.done ? parser.end() : parser.push(result.value);
        for (const event of events) {
          if (event.data === '[DONE]') return;
          yield this.#parse(event.data);
        }
        if (result.done) {
          throw new GatewayProtocolError(
            'The stream ended without [DONE]; the response is incomplete.',
          );
        }
      }
    } finally {
      // Runs on [DONE], on errors and when the consumer leaves the loop early.
      reader.cancel().catch(noop);
      this.#release();
    }
  }

  async #read(
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): Promise<ReadableStreamReadResult<Uint8Array>> {
    // Idle timeout: runs only while waiting on the network, never while the consumer holds a chunk.
    this.#call.restartTimer();
    try {
      return await abortable(reader.read(), this.#call.signal);
    } catch (error) {
      throw this.#call.classify(
        error,
        (cause) =>
          new GatewayConnectionError(
            'The connection was lost while reading the stream.',
            this.#call.attempt,
            { cause },
          ),
      );
    } finally {
      this.#call.stopTimer();
    }
  }

  #parse(data: string): ChatCompletionChunk {
    const payload = parseJson(data);
    const envelope = parseEnvelope(payload);
    if (envelope) {
      throw toApiError(this.#errorContext(), envelope, true);
    }
    if (!isChunk(payload)) {
      throw new GatewayProtocolError('The stream carried an event that is not a completion chunk.');
    }
    return payload;
  }

  #release(): void {
    this.#call.abort('released');
    this.#call.end();
    this.#body.cancel().catch(noop);
  }
}
