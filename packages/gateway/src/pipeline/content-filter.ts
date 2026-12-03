import type { ContentFilterRule } from '../config/index.js';
import { makeUsage, type ChatChunk, type ChatRequest, type ChatResponse } from '../domain/index.js';
import { GatewayError } from '../errors.js';
import type { FilterStage, Logger, Metrics } from '../observability/index.js';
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
    this.evaluate(
      this.inputRules,
      (rule) => req.messages.some((message) => rule.test.test(message.content)),
      'input',
      ctx,
    );
    return req;
  }

  onResponse(res: ChatResponse, ctx: PipelineContext): ChatResponse {
    this.evaluate(this.outputRules, (rule) => rule.test.test(res.content), 'output', ctx);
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

    for await (const chunk of chunks) {
      if (chunk.type === 'done') {
        if (held > 0) yield { type: 'delta', content: buffer.slice(buffer.length - held) };
        yield chunk;
        return;
      }
      if (chunk.content.length === 0) continue;

      const scanFrom = Math.max(0, buffer.length - (this.scanWindowChars - 1));
      buffer += chunk.content;
      held += chunk.content.length;

      for (const rule of pendingFlags) {
        if (searchFrom(rule, buffer, scanFrom) >= 0) {
          pendingFlags.delete(rule);
          this.record(rule, 'output', ctx);
        }
      }
      const block = firstBlock(blockRules, buffer, scanFrom);
      if (block) {
        this.record(block.rule, 'output', ctx);
        const heldStart = buffer.length - held;
        if (block.index > heldStart) {
          yield { type: 'delta', content: buffer.slice(heldStart, block.index) };
        }
        yield { type: 'done', finishReason: 'content_filter', usage: makeUsage(0, 0) };
        return;
      }

      if (held > this.holdBackChars) {
        const heldStart = buffer.length - held;
        held = this.holdBackChars;
        yield { type: 'delta', content: buffer.slice(heldStart, buffer.length - held) };
      }
      if (buffer.length > keep) buffer = buffer.slice(buffer.length - keep);
    }
    if (held > 0) yield { type: 'delta', content: buffer.slice(buffer.length - held) };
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
