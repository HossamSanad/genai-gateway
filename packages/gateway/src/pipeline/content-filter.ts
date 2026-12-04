import type { ContentFilterRule } from '../config/index.js';
import { makeUsage, type ChatChunk, type ChatRequest, type ChatResponse } from '../domain/index.js';
import { GatewayError } from '../errors.js';
import type { FilterStage, Logger, Metrics } from '../observability/index.js';
import { JsonUnescaper, decodeJsonView } from './json-text.js';
import type { PipelineContext, PipelineModule } from './pipeline.js';

export interface ContentFilterDeps {
  metrics: Metrics;
  logger: Logger;
}

export interface ContentFilterOptions {
  /**
   * Streamed output characters withheld from the client while later chunks are evaluated. A
   * blocked match of at most `holdBackChars + 1` characters is never partially delivered (its
   * last character arrives at most `holdBackChars` after its first). Every withheld
   * character delays the client by that much, so this trades time-to-first-token for safety.
   */
  holdBackChars?: number;
  /**
   * How far back a streamed match may start relative to the newest chunk. Matches of at most
   * this many characters are always detected; longer ones may be missed when streaming. Bounds
   * the work per chunk to this window instead of the whole accumulated output.
   */
  scanWindowChars?: number;
}

export const DEFAULT_HOLD_BACK_CHARS = 32;
export const DEFAULT_SCAN_WINDOW_CHARS = 1024;
/** Characters kept before the scan window so `\b`, `^` (with `m`) and lookbehinds see context. */
const CONTEXT_CHARS = 64;

interface CompiledRule {
  id: string;
  action: 'block' | 'flag';
  /** Stateless: no `g`/`y`, so `test` can be reused safely. */
  test: RegExp;
  /** Same pattern with `g`, used with `lastIndex` to search only the window of a stream. */
  search: RegExp;
}

interface RuleHit {
  rule: CompiledRule;
  index: number;
}

/** Streaming state of one tool call's arguments. */
interface ArgumentsWindow {
  unescaper: JsonUnescaper;
  /** Tail of the decoded arguments, for scanning. */
  window: string;
  /** Received but not yet delivered, as received. */
  held: string;
}

/**
 * What the input rules see: message text as sent, tool results and earlier calls' arguments in
 * their decoded view (JSON escapes cannot hide a match), and the tool definitions, which the
 * model reads like a prompt: names, descriptions and the decoded parameter schema.
 */
function inputTexts(req: ChatRequest): string[] {
  const texts: string[] = [];
  for (const message of req.messages) {
    if (message.role === 'tool') {
      texts.push(decodeJsonView(message.content));
      continue;
    }
    texts.push(message.content);
    if (message.role === 'assistant' && message.toolCalls) {
      for (const call of message.toolCalls) texts.push(decodeJsonView(call.arguments));
    }
  }
  for (const tool of req.tools ?? []) {
    texts.push(tool.name, tool.description ?? '');
    if (tool.parameters) texts.push(decodeJsonView(JSON.stringify(tool.parameters)));
  }
  return texts;
}

/**
 * Rule-based content filter. Rules run in configured order; the first matching `block` rule
 * rejects with `content_filtered`, and each matching `flag` rule only records a metric. The rule
 * id goes to logs and metrics; the matched text never leaves this module.
 */
export class ContentFilterModule implements PipelineModule {
  readonly name = 'contentFilter';
  private readonly inputRules: readonly CompiledRule[];
  private readonly outputRules: readonly CompiledRule[];
  private readonly holdBackChars: number;
  private readonly scanWindowChars: number;

  constructor(
    rules: readonly ContentFilterRule[],
    private readonly deps: ContentFilterDeps,
    options: ContentFilterOptions = {},
  ) {
    const compiled = rules.map((rule) => ({
      applyTo: rule.applyTo,
      rule: {
        id: rule.id,
        action: rule.action,
        test: new RegExp(rule.pattern, rule.flags),
        search: new RegExp(rule.pattern, `${rule.flags}g`),
      },
    }));
    this.inputRules = compiled.filter((c) => c.applyTo !== 'output').map((c) => c.rule);
    this.outputRules = compiled.filter((c) => c.applyTo !== 'input').map((c) => c.rule);

    this.holdBackChars = options.holdBackChars ?? DEFAULT_HOLD_BACK_CHARS;
    this.scanWindowChars =
      options.scanWindowChars ?? Math.max(DEFAULT_SCAN_WINDOW_CHARS, this.holdBackChars);
    if (!Number.isSafeInteger(this.holdBackChars) || this.holdBackChars < 0) {
      throw new RangeError('holdBackChars must be a non-negative integer');
    }
    if (!Number.isSafeInteger(this.scanWindowChars) || this.scanWindowChars < 1) {
      throw new RangeError('scanWindowChars must be a positive integer');
    }
    if (this.scanWindowChars < this.holdBackChars) {
      throw new RangeError('scanWindowChars must be at least holdBackChars');
    }
  }

  onRequest(req: ChatRequest, ctx: PipelineContext): ChatRequest {
    if (this.inputRules.length === 0) return req;
    const texts = inputTexts(req);
    this.evaluate(
      this.inputRules,
      (rule) => texts.some((text) => rule.test.test(text)),
      'input',
      ctx,
    );
    return req;
  }

  onResponse(res: ChatResponse, ctx: PipelineContext): ChatResponse {
    if (this.outputRules.length === 0) return res;
    const texts = [res.content, ...(res.toolCalls ?? []).map((c) => decodeJsonView(c.arguments))];
    this.evaluate(
      this.outputRules,
      (rule) => texts.some((text) => rule.test.test(text)),
      'output',
      ctx,
    );
    return res;
  }

  /**
   * Evaluates streamed output against a sliding window. Text reaches the client only once it is
   * `holdBackChars` behind the newest received character. On a `block` match the stream ends:
   * text before the match start is still delivered (it matched nothing), the match and anything
   * after it is not, and a `done` chunk with `finishReason: 'content_filter'` follows. Text
   * delivered earlier cannot be recalled, which only happens for matches longer than
   * `holdBackChars + 1`. The upstream call is abandoned, so the final usage is unknown and
   * reported as zero.
   *
   * Each tool call's arguments are a separate window over their decoded view (see
   * `JsonUnescaper`), with the same hold-back counted in characters as received. A block in
   * arguments ends the stream the same way; the call's held-back fragments are dropped, so the
   * client is left with a truncated call under `finish_reason: content_filter`, which it must not
   * execute. Held-back text, which matched nothing, is still delivered. When a new call starts,
   * the earlier calls' held-back fragments are released: their arguments are complete in a
   * stream that sends calls one after another, as every known upstream does.
   */
  onStream(chunks: AsyncIterable<ChatChunk>, ctx: PipelineContext): AsyncIterable<ChatChunk> {
    if (this.outputRules.length === 0) return chunks;
    return this.filterStream(chunks, ctx);
  }

  private async *filterStream(
    chunks: AsyncIterable<ChatChunk>,
    ctx: PipelineContext,
  ): AsyncIterable<ChatChunk> {
    const pendingFlags = new Set(this.outputRules.filter((rule) => rule.action === 'flag'));
    const blockRules = this.outputRules.filter((rule) => rule.action === 'block');
    const keep = this.scanWindowChars - 1 + CONTEXT_CHARS;
    // The tail of the received text; its last `held` characters have not been delivered yet.
    let buffer = '';
    let held = 0;
    const calls = new Map<number, ArgumentsWindow>();

    /** Appends `piece` to a window; returns the first blocking hit, after recording flags. */
    const scan = (window: string, piece: string): { window: string; block?: RuleHit } => {
      const scanFrom = Math.max(0, window.length - (this.scanWindowChars - 1));
      const next = window + piece;
      for (const rule of pendingFlags) {
        if (searchFrom(rule, next, scanFrom) >= 0) {
          pendingFlags.delete(rule);
          this.record(rule, 'output', ctx);
        }
      }
      const block = firstBlock(blockRules, next, scanFrom);
      return block ? { window: next, block } : { window: next };
    };
    function* releaseCalls(): Generator<ChatChunk> {
      for (const [index, call] of [...calls].sort(([a], [b]) => a - b)) {
        if (call.held.length === 0) continue;
        yield { type: 'tool_call_delta', index, argumentsDelta: call.held };
        call.held = '';
      }
    }
    const heldText = (): ChatChunk[] =>
      held > 0 ? [{ type: 'delta', content: buffer.slice(buffer.length - held) }] : [];
    const blocked: ChatChunk = {
      type: 'done',
      finishReason: 'content_filter',
      usage: makeUsage(0, 0),
    };

    for await (const chunk of chunks) {
      if (chunk.type === 'done') {
        yield* heldText();
        yield* releaseCalls();
        yield chunk;
        return;
      }
      if (chunk.type === 'tool_call_delta') {
        let call = calls.get(chunk.index);
        if (!call) {
          yield* releaseCalls();
          call = { unescaper: new JsonUnescaper(), window: '', held: '' };
          calls.set(chunk.index, call);
        }
        const decoded = call.unescaper.push(chunk.argumentsDelta);
        if (decoded.length > 0) {
          const result = scan(call.window, decoded);
          if (result.block) {
            this.record(result.block.rule, 'output', ctx);
            yield* heldText();
            yield blocked;
            return;
          }
          call.window = result.window.length > keep ? result.window.slice(-keep) : result.window;
        }
        call.held += chunk.argumentsDelta;
        let ready = '';
        if (call.held.length > this.holdBackChars) {
          ready = call.held.slice(0, call.held.length - this.holdBackChars);
          call.held = call.held.slice(ready.length);
        }
        if (ready || chunk.id !== undefined || chunk.name !== undefined) {
          yield { ...chunk, argumentsDelta: ready };
        }
        continue;
      }
      if (chunk.content.length === 0) continue;

      const result = scan(buffer, chunk.content);
      buffer = result.window;
      held += chunk.content.length;
      if (result.block) {
        this.record(result.block.rule, 'output', ctx);
        const heldStart = buffer.length - held;
        if (result.block.index > heldStart) {
          yield { type: 'delta', content: buffer.slice(heldStart, result.block.index) };
        }
        yield blocked;
        return;
      }

      if (held > this.holdBackChars) {
        const heldStart = buffer.length - held;
        held = this.holdBackChars;
        yield { type: 'delta', content: buffer.slice(heldStart, buffer.length - held) };
      }
      if (buffer.length > keep) buffer = buffer.slice(buffer.length - keep);
    }
    yield* heldText();
    yield* releaseCalls();
  }

  /** Runs `rules` in order; flags are recorded, the first block is recorded and thrown. */
  private evaluate(
    rules: readonly CompiledRule[],
    matches: (rule: CompiledRule) => boolean,
    stage: FilterStage,
    ctx: PipelineContext,
  ): void {
    for (const rule of rules) {
      if (!matches(rule)) continue;
      this.record(rule, stage, ctx);
      if (rule.action === 'block') {
        throw new GatewayError(
          'content_filtered',
          stage === 'input'
            ? 'The request was blocked by the content filter.'
            : 'The response was blocked by the content filter.',
        );
      }
    }
  }

  private record(rule: CompiledRule, stage: FilterStage, ctx: PipelineContext): void {
    this.deps.metrics.countContentFilter({ rule: rule.id, action: rule.action, stage });
    const fields = { requestId: ctx.requestId, rule: rule.id, action: rule.action, stage };
    if (rule.action === 'block') this.deps.logger.warn(fields, 'content filter blocked');
    else this.deps.logger.info(fields, 'content filter flagged');
  }
}

function searchFrom(rule: CompiledRule, text: string, from: number): number {
  rule.search.lastIndex = from;
  const match = rule.search.exec(text);
  return match ? match.index : -1;
}

/**
 * The first block rule in configured order that matches is the one reported; the cut is at the
 * earliest start of any matching block rule, so no blocked phrase is partially delivered.
 */
function firstBlock(
  rules: readonly CompiledRule[],
  text: string,
  from: number,
): RuleHit | undefined {
  let hit: RuleHit | undefined;
  for (const rule of rules) {
    const index = searchFrom(rule, text, from);
    if (index < 0) continue;
    if (!hit) hit = { rule, index };
    else hit.index = Math.min(hit.index, index);
  }
  return hit;
}
