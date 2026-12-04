import type { ChatMessage } from '../domain/index.js';

const TOKEN = /[A-Za-z0-9]+|[^\sA-Za-z0-9]/g;
const ALPHANUMERIC = /[A-Za-z0-9]/;

/** Deterministic token estimate: each alphanumeric run and each other non-space char is a token. */
export function estimateTokens(text: string): number {
  return text.match(TOKEN)?.length ?? 0;
}

/** Content tokens plus one per message for the role. */
export function estimatePromptTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(message.content) + 1, 0);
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
