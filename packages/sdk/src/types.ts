/** Wire types of the gateway's OpenAI-compatible API (see docs/architecture.md, "Public HTTP API"). */

/** Roles of plain text messages; a `tool` message is a `ToolMessage`. */
export type Role = 'system' | 'user' | 'assistant';

/** A function the model may call. */
export interface FunctionDefinition {
  /** 1 to 64 characters of `a-z`, `A-Z`, `0-9`, `_` and `-`; unique within a request. */
  name: string;
  description?: string;
  /** A JSON Schema of type `object` describing the arguments. */
  parameters?: Record<string, unknown>;
  /** Forwarded to OpenAI-compatible upstreams; not applied by the Anthropic adapter. */
  strict?: boolean;
}

export interface Tool {
  type: 'function';
  function: FunctionDefinition;
}

/** `auto` (the default), `none`, `required` (at least one call), or one named function. */
export type ToolChoice =
  'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };

/** A call the model made. `arguments` is JSON text as the model wrote it; see `parseToolArguments`. */
export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface SystemMessage {
  role: 'system';
  content: string;
}

export interface UserMessage {
  role: 'user';
  content: string;
}

/**
 * An assistant turn in the history: text, tool calls, or both. Content may be `null` or absent
 * only when there are tool calls.
 */
export type AssistantMessage =
  | { role: 'assistant'; content: string; tool_calls?: readonly ToolCall[] | undefined }
  | { role: 'assistant'; content?: string | null; tool_calls: readonly ToolCall[] };

/** The result of one tool call, answering a call of the assistant message right before it. */
export interface ToolMessage {
  role: 'tool';
  tool_call_id: string;
  content: string;
}

export type ChatMessage = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

export type FinishReason = 'stop' | 'length' | 'content_filter' | 'tool_calls';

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
  /** At most 128. */
  tools?: readonly Tool[];
  /** Only together with `tools`. */
  tool_choice?: ToolChoice;
  /** Only together with `tools`; `false` asks for at most one call per turn. */
  parallel_tool_calls?: boolean;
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
    message: ChatCompletionMessage;
    finish_reason: FinishReason;
  }[];
  usage: Usage;
}

/**
 * The reply. With tool calls, `content` is `null` unless the model also wrote text; without,
 * it is a string. Checking `tool_calls` narrows `content`. It can be sent back as history as is.
 */
export type ChatCompletionMessage =
  | { role: 'assistant'; content: string; tool_calls?: undefined }
  | { role: 'assistant'; content: string | null; tool_calls: ToolCall[] };

/**
 * A fragment of a streamed tool call. The first fragment of each call carries `id`, `type` and
 * `function.name`; later ones only `index` and an `arguments` piece. Concatenate the pieces per
 * `index` (or let `collect()` do it).
 */
export interface ToolCallDelta {
  index: number;
  id?: string;
  type?: 'function';
  function: { name?: string; arguments: string };
}

export interface ChatCompletionChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: {
    index: number;
    delta: { role?: 'assistant'; content?: string; tool_calls?: ToolCallDelta[] };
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
