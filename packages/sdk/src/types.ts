/** Wire types of the gateway's OpenAI-compatible API (see docs/architecture.md, "Public HTTP API"). */

export type Role = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: Role;
  content: string;
}

export type FinishReason = 'stop' | 'length' | 'content_filter';

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

/** A prompt template defined in the gateway's config, filled in server-side. */
export interface TemplateRef {
  id: string;
  /** Every placeholder of the template, and nothing else; the gateway rejects missing or unused variables. */
  variables?: Readonly<Record<string, string>>;
}

interface ChatCompletionParamsBase {
  /** A model alias from the gateway's config, never a raw provider model. */
  model: string;
  /** 0..2 */
  temperature?: number;
  max_tokens?: number;
}

/** Exactly one of `messages` or `template`; the other must be absent. */
export type MessagesOrTemplate =
  | { messages: readonly ChatMessage[]; template?: never }
  | { template: TemplateRef; messages?: never };

export type ChatCompletionCreateParamsNonStreaming = ChatCompletionParamsBase &
  MessagesOrTemplate & { stream?: false };

export type ChatCompletionCreateParamsStreaming = ChatCompletionParamsBase &
  MessagesOrTemplate & { stream: true };

export type ChatCompletionCreateParams = ChatCompletionParamsBase &
  MessagesOrTemplate & { stream?: boolean };

export interface ChatCompletion {
  id: string;
  object: 'chat.completion';
  /** Unix seconds. */
  created: number;
  /** The alias that was requested; the upstream model is in the response metadata. */
  model: string;
  choices: {
    index: number;
    message: { role: 'assistant'; content: string };
    finish_reason: FinishReason;
  }[];
  usage: Usage;
}

export interface ChatCompletionChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: {
    index: number;
    delta: { role?: 'assistant'; content?: string };
    finish_reason: FinishReason | null;
  }[];
  /** Present on the final chunk only, together with `finish_reason`. */
  usage?: Usage;
}

export interface Model {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
}

export interface ModelList {
  object: 'list';
  data: Model[];
}
