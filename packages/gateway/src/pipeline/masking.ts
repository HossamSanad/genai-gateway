import { randomBytes } from 'node:crypto';
import type { ChatChunk, ChatMessage, ChatRequest, ChatResponse } from '../domain/index.js';
import type { Metrics } from '../observability/index.js';
import { detectPii, type PiiEntity } from './pii.js';
import type { PipelineContext, PipelineModule } from './pipeline.js';

const STATE_KEY = 'masking';
const TOKEN_FORMAT = /^[0-9a-f]{8}$/;
const MAX_TOKEN_ATTEMPTS = 16;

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
  private readonly pattern: RegExp;

  constructor(readonly token: string) {
    if (!TOKEN_FORMAT.test(token)) throw new Error('masking token must be 8 lower-case hex chars');
    this.pattern = new RegExp(`<(?:EMAIL|PHONE|IBAN|CARD)_\\d+_${token}>`, 'g');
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

  /** Restores this session's placeholders; anything else, placeholder-like or not, is kept. */
  unmask(text: string): string {
    if (this.byPlaceholder.size === 0) return text;
    return text.replace(
      this.pattern,
      (placeholder) => this.byPlaceholder.get(placeholder) ?? placeholder,
    );
  }

  private placeholderFor(entity: PiiEntity, value: string): string {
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
 * placeholders is held back and everything before it is emitted at once. Placeholders contain
 * `<` only as their first character, so no placeholder occurrence can straddle the cut: one that
 * started before it would make an earlier suffix a placeholder prefix (or be complete already).
 * The hold-back is therefore both safe and minimal, and never longer than the longest
 * placeholder minus one character.
 */
export class StreamUnmasker {
  private pending = '';
  private readonly prefixes = new Set<string>();
  private readonly maxHold: number;

  constructor(private readonly session: MaskingSession) {
    let longest = 0;
    for (const placeholder of session.placeholders) {
      longest = Math.max(longest, placeholder.length);
      for (let i = 1; i < placeholder.length; i += 1) this.prefixes.add(placeholder.slice(0, i));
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
    return this.session.unmask(ready);
  }

  /** Returns everything still held back, e.g. at end of stream. */
  flush(): string {
    const rest = this.pending;
    this.pending = '';
    return this.session.unmask(rest);
  }

  private holdStart(): number {
    const text = this.pending;
    for (let p = Math.max(0, text.length - this.maxHold); p < text.length; p += 1) {
      if (text[p] === '<' && this.prefixes.has(text.slice(p))) return p;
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
    const session = new MaskingSession(this.uniqueToken(req.messages));
    ctx.state.set(STATE_KEY, session);
    const counts = new Map<PiiEntity, number>();
    const messages = req.messages.map((message) => ({
      ...message,
      content: session.mask(message.content, counts),
    }));
    for (const [entity, count] of counts) {
      this.metrics.countPiiMasked({ entity: entity.toLowerCase() }, count);
    }
    return { ...req, messages };
  }

  onResponse(res: ChatResponse, ctx: PipelineContext): ChatResponse {
    const session = sessionOf(ctx);
    if (!session || session.size === 0) return res;
    return { ...res, content: session.unmask(res.content) };
  }

  async *onStream(
    chunks: AsyncIterable<ChatChunk>,
    ctx: PipelineContext,
  ): AsyncIterable<ChatChunk> {
    const session = sessionOf(ctx);
    if (!session || session.size === 0) {
      yield* chunks;
      return;
    }
    const unmasker = new StreamUnmasker(session);
    for await (const chunk of chunks) {
      if (chunk.type === 'delta') {
        const ready = unmasker.push(chunk.content);
        if (ready) yield { type: 'delta', content: ready };
        continue;
      }
      const rest = unmasker.flush();
      if (rest) yield { type: 'delta', content: rest };
      yield chunk;
    }
    const rest = unmasker.flush();
    if (rest) yield { type: 'delta', content: rest };
  }

  /**
   * A token that occurs nowhere in the request. With 32 random bits a retry is practically never
   * needed; the check is what turns "unlikely" into "guaranteed".
   */
  private uniqueToken(messages: readonly ChatMessage[]): string {
    for (let attempt = 0; attempt < MAX_TOKEN_ATTEMPTS; attempt += 1) {
      const token = this.token();
      if (!messages.some((message) => message.content.includes(token))) return token;
    }
    throw new Error('could not choose a masking token absent from the request');
  }
}

function sessionOf(ctx: PipelineContext): MaskingSession | undefined {
  const session = ctx.state.get(STATE_KEY);
  return session instanceof MaskingSession ? session : undefined;
}
