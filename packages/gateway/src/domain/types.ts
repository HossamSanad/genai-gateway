/**
 * Provider-neutral request/response types. Routes translate the OpenAI wire format to and from
 * these; providers translate them to and from their upstream wire format.
 */

export type Role = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: Role;
  content: string;
}

export interface ChatRequest {
  /** Upstream model id once routed; the router overwrites whatever the caller put here. */
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type FinishReason = 'stop' | 'length' | 'content_filter';

export interface ChatResponse {
  content: string;
  finishReason: FinishReason;
  usage: Usage;
}

export type ChatChunk =
  { type: 'delta'; content: string } | { type: 'done'; finishReason: FinishReason; usage: Usage };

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
