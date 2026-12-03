import type { ChatMessage } from '../domain/index.js';

const TOKEN = /[A-Za-z0-9]+|[^\sA-Za-z0-9]/g;

/** Deterministic token estimate: each alphanumeric run and each other non-space char is a token. */
export function estimateTokens(text: string): number {
  return text.match(TOKEN)?.length ?? 0;
}

/** Content tokens plus one per message for the role. */
export function estimatePromptTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(message.content) + 1, 0);
}
