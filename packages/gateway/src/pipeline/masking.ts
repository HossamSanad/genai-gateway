import { randomBytes } from 'node:crypto';
import type {
  ChatChunk,
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ToolCallDelta,
} from '../domain/index.js';
import type { Metrics } from '../observability/index.js';
import { decodeJsonView, isJsonText, jsonStringBody, rewriteJsonLiterals } from './json-text.js';
import { detectPii, type PiiEntity } from './pii.js';
import type { PipelineContext, PipelineModule } from './pipeline.js';

const STATE_KEY = 'masking';
const TOKEN_FORMAT = /^[0-9a-f]{8}$/;
const MAX_TOKEN_ATTEMPTS = 16;
const ENTITIES = 'EMAIL|PHONE|IBAN|CARD';
const INTEGER = /^-?\d+$/;

/**
 * How a placeholder may be written inside JSON text: `<` and `>` literally or as the `\u003c` /
 * `\u003e` escapes some JSON encoders emit by default (Go's `encoding/json` among them, which
 * Ollama is written with). The placeholder's other characters never need escaping.
 */
const JSON_OPENERS = ['<', '\\u003c', '\\u003C'] as const;
const JSON_CLOSERS = ['>', '\\u003e', '\\u003E'] as const;

/**
 * Where restored text goes. `text`: plain text, the value is inserted as is. `json`: JSON text
 * (tool-call arguments), where a placeholder sits inside a string literal: escaped forms are
 * recognised too, and the value is inserted JSON-string-escaped so the document stays valid and
 * decodes to the original value.
 */
export type UnmaskMode = 'text' | 'json';

/** 32 random bits as 8 lower-case hex characters. */
export function randomToken(): string {
  return randomBytes(4).toString('hex');
}

/**
 * The placeholder mapping of one request.
 *
 * Placeholders look like `<EMAIL_1_3f9a2c7e>`: entity, per-entity counter, and a per-request
 * token. Only strings carrying this request's token are ever restored, and the token is chosen
 * so that it does not occur anywhere in the request (see `MaskingModule.onRequest`). Therefore
 * any token-bearing placeholder in the output can only have come from the gateway itself; text
 * the user typed, such as a literal `<EMAIL_1>` or a placeholder copied from an earlier
 * response, is never turned into a real value and round-trips unchanged. Escaping user text
 * instead would also be sound but would change what the model sees.
 */
export class MaskingSession {
  private readonly byValue = new Map<string, string>();
  private readonly byPlaceholder = new Map<string, string>();
  private readonly counters: Record<PiiEntity, number> = { EMAIL: 0, PHONE: 0, IBAN: 0, CARD: 0 };
  private readonly textPattern: RegExp;
  private readonly jsonPattern: RegExp;

  constructor(readonly token: string) {
    if (!TOKEN_FORMAT.test(token)) throw new Error('masking token must be 8 lower-case hex chars');
    this.textPattern = new RegExp(`<(?:${ENTITIES})_\\d+_${token}>`, 'g');
    this.jsonPattern = new RegExp(
      `(?:<|\\\\u003[cC])((?:${ENTITIES})_\\d+_${token})(?:>|\\\\u003[eE])`,
      'g',
    );
  }

  /** Every placeholder issued so far. */
  get placeholders(): Iterable<string> {
    return this.byPlaceholder.keys();
  }

  get size(): number {
    return this.byPlaceholder.size;
  }

  /** Replaces PII in `text`; `counts` accumulates masked occurrences per entity. */
  mask(text: string, counts: Map<PiiEntity, number>): string {
    const matches = detectPii(text);
    if (matches.length === 0) return text;
    let out = '';
    let cursor = 0;
    for (const { entity, start, end } of matches) {
      out += text.slice(cursor, start) + this.placeholderFor(entity, text.slice(start, end));
      cursor = end;
      counts.set(entity, (counts.get(entity) ?? 0) + 1);
    }
    return out + text.slice(cursor);
  }

  /**
   * Masks JSON text (tool-call arguments, tool results) by its decoded string values and its
   * integers, so an escape such as `\u0040` cannot hide an e-mail address and a card number
   * written as a JSON number is caught too (it becomes a string holding the placeholder).
   * Object keys are masked like values: a key is only rewritten when it is itself PII (a map
   * keyed by e-mail address), which no schema-defined key is. Every other byte is kept. Text
   * that is not valid JSON is masked as plain text.
   */
  maskJson(text: string, counts: Map<PiiEntity, number>): string {
    if (!isJsonText(text)) return this.mask(text, counts);
    return rewriteJsonLiterals(text, (value, kind) =>
      // Fractions and exponents are never PII; masking them would only turn numbers into strings.
      kind === 'number' && !INTEGER.test(value) ? value : this.mask(value, counts),
    );
  }

  /** Restores this session's placeholders; anything else, placeholder-like or not, is kept. */
  unmask(text: string, mode: UnmaskMode = 'text'): string {
    if (this.byPlaceholder.size === 0) return text;
    if (mode === 'text') {
      return text.replace(
        this.textPattern,
        (placeholder) => this.byPlaceholder.get(placeholder) ?? placeholder,
      );
    }
    return text.replace(this.jsonPattern, (written, body: string) => {
      const value = this.byPlaceholder.get(`<${body}>`);
      return value === undefined ? written : jsonStringBody(value);
    });
  }

  /** Every way a placeholder may be written in `mode`. */
  forms(mode: UnmaskMode): string[] {
    const placeholders = [...this.byPlaceholder.keys()];
    if (mode === 'text') return placeholders;
    return placeholders.flatMap((placeholder) => {
      const body = placeholder.slice(1, -1);
      return JSON_OPENERS.flatMap((open) => JSON_CLOSERS.map((close) => open + body + close));
    });
  }

  /** The placeholder for `value`, issued on first use. */
  placeholderFor(entity: PiiEntity, value: string): string {
    const existing = this.byValue.get(value);
    if (existing) return existing;
    this.counters[entity] += 1;
    const placeholder = `<${entity}_${this.counters[entity]}_${this.token}>`;
    this.byValue.set(value, placeholder);
    this.byPlaceholder.set(placeholder, value);
    return placeholder;
  }
}

/**
 * Restores placeholders in a stream of text fragments. A placeholder can be split anywhere, so
 * the longest suffix of the received text that is a proper prefix of one of the session's
 * placeholder forms is held back and everything before it is emitted at once. Every form starts
 * with `<` or `\u003c`, and neither occurs inside a form (the only other backslash begins the
 * closing `\u003e`, which no form starts with), so no occurrence can straddle the cut: one that
 * started before it would make an earlier suffix a form prefix (or be complete already). The
 * hold-back is therefore both safe and minimal, and never longer than the longest form minus one
 * character.
 */
export class StreamUnmasker {
  private pending = '';
  private readonly prefixes = new Set<string>();
  private readonly maxHold: number;

  constructor(
    private readonly session: MaskingSession,
    private readonly mode: UnmaskMode = 'text',
  ) {
    let longest = 0;
    for (const form of session.forms(mode)) {
      longest = Math.max(longest, form.length);
      for (let i = 1; i < form.length; i += 1) this.prefixes.add(form.slice(0, i));
    }
    this.maxHold = Math.max(0, longest - 1);
  }

  /** Characters currently held back. */
  get held(): number {
    return this.pending.length;
  }

  /** Adds a fragment and returns the text that can be emitted now (possibly empty). */
  push(fragment: string): string {
    this.pending += fragment;
    const cut = this.holdStart();
    const ready = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    return this.session.unmask(ready, this.mode);
  }

  /** Returns everything still held back, e.g. at end of stream. */
  flush(): string {
    const rest = this.pending;
    this.pending = '';
    return this.session.unmask(rest, this.mode);
  }

  private holdStart(): number {
    const text = this.pending;
    for (let p = Math.max(0, text.length - this.maxHold); p < text.length; p += 1) {
      const char = text[p];
      if ((char === '<' || char === '\\') && this.prefixes.has(text.slice(p))) return p;
    }
    return text.length;
  }
}

export interface MaskingOptions {
  /** Source of the per-request placeholder token; injectable for deterministic tests. */
  token?: () => string;
}

/**
 * Masks e-mail addresses, phone numbers, IBANs and payment card numbers in the request and
 * restores them in the response. The mapping lives only in `ctx.state` for the request; values
 * are never logged and only per-entity counts reach metrics.
 *
 * Masked: message text, tool results and the arguments of earlier tool calls (both as JSON,
 * see `MaskingSession.maskJson`). Not masked: tool definitions, tool names and call ids, which
 * the client's developer writes and the model needs verbatim. Restored: text, and the
 * arguments of the tool calls the model makes, since the client executes those.
 */
export class MaskingModule implements PipelineModule {
  readonly name = 'masking';
  private readonly token: () => string;

  constructor(
    readonly metrics: Metrics,
    options: MaskingOptions = {},
  ) {
    this.token = options.token ?? randomToken;
  }

  onRequest(req: ChatRequest, ctx: PipelineContext): ChatRequest {
    const session = new MaskingSession(this.uniqueToken(req));
    ctx.state.set(STATE_KEY, session);
    const counts = new Map<PiiEntity, number>();
    const messages = req.messages.map((message): ChatMessage => {
      switch (message.role) {
        case 'tool':
          return { ...message, content: session.maskJson(message.content, counts) };
        case 'assistant':
          return {
            ...message,
            content: session.mask(message.content, counts),
            ...(message.toolCalls
              ? {
                  toolCalls: message.toolCalls.map((call) => ({
                    ...call,
                    arguments: session.maskJson(call.arguments, counts),
                  })),
                }
              : {}),
          };
        default:
          return { ...message, content: session.mask(message.content, counts) };
      }
    });
    for (const [entity, count] of counts) {
      this.metrics.countPiiMasked({ entity: entity.toLowerCase() }, count);
    }
    return { ...req, messages };
  }

  onResponse(res: ChatResponse, ctx: PipelineContext): ChatResponse {
    const session = sessionOf(ctx);
    if (!session || session.size === 0) return res;
    return {
      ...res,
      content: session.unmask(res.content),
      ...(res.toolCalls
        ? {
            toolCalls: res.toolCalls.map((call) => ({
              ...call,
              arguments: session.unmask(call.arguments, 'json'),
            })),
          }
        : {}),
    };
  }

  /**
   * One independent hold-back for the text and one per tool call, so fragments of one call
   * may be interleaved with text and with other calls in any order. Everything still held is
   * flushed before `done`: text first, then the calls in index order. Fragments of one call are
   * never reordered, and a call's first fragment (with its id and name) is always passed on. A
   * well-formed call's arguments end in `}`, which is no placeholder prefix, so its hold-back is
   * already empty when the next call starts.
   */
  async *onStream(
    chunks: AsyncIterable<ChatChunk>,
    ctx: PipelineContext,
  ): AsyncIterable<ChatChunk> {
    const session = sessionOf(ctx);
    if (!session || session.size === 0) {
      yield* chunks;
      return;
    }
    const text = new StreamUnmasker(session, 'text');
    const calls = new Map<number, StreamUnmasker>();
    function* flush(): Generator<ChatChunk> {
      const rest = text.flush();
      if (rest) yield { type: 'delta', content: rest };
      const indexes = [...calls.keys()].sort((a, b) => a - b);
      for (const index of indexes) {
        const argumentsDelta = calls.get(index)?.flush() ?? '';
        if (argumentsDelta) yield { type: 'tool_call_delta', index, argumentsDelta };
      }
    }
    for await (const chunk of chunks) {
      if (chunk.type === 'delta') {
        const ready = text.push(chunk.content);
        if (ready) yield { type: 'delta', content: ready };
        continue;
      }
      if (chunk.type === 'tool_call_delta') {
        let unmasker = calls.get(chunk.index);
        if (!unmasker) {
          unmasker = new StreamUnmasker(session, 'json');
          calls.set(chunk.index, unmasker);
        }
        const ready = unmasker.push(chunk.argumentsDelta);
        if (ready || chunk.id !== undefined || chunk.name !== undefined) {
          yield { ...chunk, argumentsDelta: ready } satisfies ToolCallDelta;
        }
        continue;
      }
      yield* flush();
      yield chunk;
    }
    yield* flush();
  }

  /**
   * A token that occurs nowhere in the request, including the decoded form of JSON the model
   * reads. With 32 random bits a retry is practically never needed; the check is what turns
   * "unlikely" into "guaranteed".
   */
  private uniqueToken(req: ChatRequest): string {
    const texts = requestTexts(req);
    for (let attempt = 0; attempt < MAX_TOKEN_ATTEMPTS; attempt += 1) {
      const token = this.token();
      if (!texts.some((text) => text.includes(token))) return token;
    }
    throw new Error('could not choose a masking token absent from the request');
  }
}

/** Every text of the request the model reads. */
function requestTexts(req: ChatRequest): string[] {
  const texts: string[] = [];
  for (const message of req.messages) {
    texts.push(message.content);
    if (message.role === 'tool') {
      texts.push(message.toolCallId, decodeJsonView(message.content));
    } else if (message.role === 'assistant' && message.toolCalls) {
      for (const call of message.toolCalls) {
        texts.push(call.id, call.name, call.arguments, decodeJsonView(call.arguments));
      }
    }
  }
  if (req.tools) texts.push(decodeJsonView(JSON.stringify(req.tools)));
  return texts;
}

function sessionOf(ctx: PipelineContext): MaskingSession | undefined {
  const session = ctx.state.get(STATE_KEY);
  return session instanceof MaskingSession ? session : undefined;
}
