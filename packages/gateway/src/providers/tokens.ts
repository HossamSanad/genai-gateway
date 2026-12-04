import type { ChatMessage, ToolCall, ToolCallDelta, ToolDefinition } from '../domain/index.js';

const TOKEN = /[A-Za-z0-9]+|[^\sA-Za-z0-9]/g;
const ALPHANUMERIC = /[A-Za-z0-9]/;

/** Deterministic token estimate: each alphanumeric run and each other non-space char is a token. */
export function estimateTokens(text: string): number {
  return text.match(TOKEN)?.length ?? 0;
}

/** Name, description and JSON schema of each tool, plus one per tool. */
export function estimateToolTokens(tools: readonly ToolDefinition[] | undefined): number {
  if (!tools) return 0;
  return tools.reduce(
    (sum, tool) =>
      sum +
      1 +
      estimateTokens(tool.name) +
      estimateTokens(tool.description ?? '') +
      (tool.parameters === undefined ? 0 : estimateTokens(JSON.stringify(tool.parameters))),
    0,
  );
}

function estimateCallTokens(calls: readonly ToolCall[] | undefined): number {
  if (!calls) return 0;
  return calls.reduce(
    (sum, call) => sum + estimateTokens(call.name) + estimateTokens(call.arguments),
    0,
  );
}

/**
 * Prompt tokens of a request: per message its content plus one for the role, plus the ids,
 * names and arguments of earlier tool calls and the id a tool result answers; plus the tool
 * definitions, which providers also bill as input.
 */
export function estimatePromptTokens(
  messages: readonly ChatMessage[],
  tools?: readonly ToolDefinition[],
): number {
  let sum = estimateToolTokens(tools);
  for (const message of messages) {
    sum += estimateTokens(message.content) + 1;
    if (message.role === 'assistant' && message.toolCalls) {
      sum += estimateCallTokens(message.toolCalls);
      sum += message.toolCalls.reduce((ids, call) => ids + estimateTokens(call.id), 0);
    } else if (message.role === 'tool') {
      sum += estimateTokens(message.toolCallId);
    }
  }
  return sum;
}

/**
 * Completion tokens of a response: its text plus each tool call's name and arguments (call ids
 * are assigned by the provider, not generated as output).
 */
export function estimateCompletionTokens(response: {
  content: string;
  toolCalls?: readonly ToolCall[] | undefined;
}): number {
  return estimateTokens(response.content) + estimateCallTokens(response.toolCalls);
}

/**
 * `estimateTokens` over a text that arrives in pieces, in O(1) memory: after any sequence of
 * `add` calls, `tokens` equals `estimateTokens` of the concatenated pieces.
 *
 * Summing `estimateTokens` per piece is not the same: an alphanumeric run split across two pieces
 * (`"hel" + "lo"`) would count twice. That is the only token that can span a boundary (every
 * other token is one UTF-16 code unit, and the pattern has no `u` flag, so a split surrogate pair
 * counts the same either way), so it suffices to remember whether the previous piece ended inside
 * an alphanumeric run.
 */
export class TokenCounter {
  private count = 0;
  private endsInRun = false;

  get tokens(): number {
    return this.count;
  }

  add(piece: string): void {
    if (piece.length === 0) return;
    this.count += estimateTokens(piece);
    if (this.endsInRun && ALPHANUMERIC.test(piece.charAt(0))) this.count -= 1;
    this.endsInRun = ALPHANUMERIC.test(piece.charAt(piece.length - 1));
  }
}

/**
 * `estimateCompletionTokens` over a stream of text deltas and tool-call fragments, without
 * keeping any of the text: one `TokenCounter` for the text and one per tool call (a count and a
 * flag each), so memory grows with the number of calls, never with their length. Text and the
 * calls are separate texts, so a run split between a text delta and an argument fragment, or
 * between two calls, is not merged. After any interleaving of fragments, `tokens` equals
 * `estimateCompletionTokens` of the assembled response.
 */
export class CompletionCounter {
  private readonly text = new TokenCounter();
  private readonly calls = new Map<number, TokenCounter>();
  private total = 0;

  get tokens(): number {
    return this.total;
  }

  /** Number of distinct tool calls seen. */
  get toolCalls(): number {
    return this.calls.size;
  }

  addText(piece: string): void {
    this.total += countInto(this.text, piece);
  }

  addToolCall(delta: Pick<ToolCallDelta, 'index' | 'name' | 'argumentsDelta'>): void {
    let counter = this.calls.get(delta.index);
    if (!counter) {
      counter = new TokenCounter();
      this.calls.set(delta.index, counter);
    }
    if (delta.name !== undefined) this.total += estimateTokens(delta.name);
    this.total += countInto(counter, delta.argumentsDelta);
  }
}

function countInto(counter: TokenCounter, piece: string): number {
  const before = counter.tokens;
  counter.add(piece);
  return counter.tokens - before;
}
