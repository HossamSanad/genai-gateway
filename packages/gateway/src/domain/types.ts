/**
 * Provider-neutral request/response types. Routes translate the OpenAI wire format to and from
 * these; providers translate them to and from their upstream wire format.
 */

export type Role = 'system' | 'user' | 'assistant' | 'tool';

/** A function the model may call. Names, descriptions and schemas come from the client. */
export interface ToolDefinition {
  name: string;
  description?: string;
  /** A JSON Schema object describing the arguments. */
  parameters?: Record<string, unknown>;
  /** OpenAI structured-outputs flag; forwarded only where the upstream understands it. */
  strict?: boolean;
}

/** `auto`: the model decides; `none`: no call; `required`: at least one call; or one named tool. */
export type ToolChoice = 'auto' | 'none' | 'required' | { name: string };

/** A call the model made. `arguments` is JSON text as generated, not necessarily valid. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface SystemMessage {
  role: 'system';
  content: string;
}

export interface UserMessage {
  role: 'user';
  content: string;
}

/** `content` is `''` when the model only called tools (`null` on the wire). */
export interface AssistantMessage {
  role: 'assistant';
  content: string;
  /** Absent or non-empty. */
  toolCalls?: readonly ToolCall[];
}

/** The client's result for one tool call, sent back to the model. */
export interface ToolMessage {
  role: 'tool';
  toolCallId: string;
  content: string;
}

export type ChatMessage = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

export interface ChatRequest {
  /** Upstream model id once routed; the router overwrites whatever the caller put here. */
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  /** Absent or non-empty. */
  tools?: readonly ToolDefinition[];
  /** Only set together with `tools`. */
  toolChoice?: ToolChoice;
  /** Only set together with `tools`; `false` asks for at most one call per turn. */
  parallelToolCalls?: boolean;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type FinishReason = 'stop' | 'length' | 'content_filter' | 'tool_calls';

export interface ChatResponse {
  /** `''` when the model produced no text. */
  content: string;
  /** Absent or non-empty: present only when the model called tools. */
  toolCalls?: readonly ToolCall[];
  finishReason: FinishReason;
  usage: Usage;
}

/**
 * A fragment of a streamed tool call. `index` numbers calls from 0 in the order of their first
 * fragment, and that first fragment carries `id` and `name`; later fragments of the same index
 * carry only `argumentsDelta`. The concatenated `argumentsDelta` of one index are the call's
 * `arguments`. Fragments of different calls, and text deltas, may interleave.
 */
export interface ToolCallDelta {
  type: 'tool_call_delta';
  index: number;
  id?: string;
  name?: string;
  argumentsDelta: string;
}

export type ChatChunk =
  | { type: 'delta'; content: string }
  | ToolCallDelta
  | { type: 'done'; finishReason: FinishReason; usage: Usage };

/** A reference to a configured prompt template, resolved by the templating pipeline module. */
export interface TemplateRef {
  id: string;
  variables: Record<string, string>;
}

export interface RateLimitSettings {
  requestsPerMinute: number;
}

export interface QuotaSettings {
  tokensPerDay: number;
}

/** Per-tenant pipeline module switches, keyed by `PipelineModule.name`. */
export interface TenantPipelineSettings {
  masking: boolean;
  contentFilter: boolean;
}

export interface Tenant {
  id: string;
  name: string;
  allowedModels: readonly string[];
  rateLimit: RateLimitSettings;
  quota: QuotaSettings;
  pipeline: TenantPipelineSettings;
}

export function makeUsage(promptTokens: number, completionTokens: number): Usage {
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}
