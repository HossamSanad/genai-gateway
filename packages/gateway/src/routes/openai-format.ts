import { z } from 'zod';
import type {
  ChatRequest,
  ChatResponse,
  FinishReason,
  TemplateRef,
  Usage,
} from '../domain/index.js';

/** The OpenAI-compatible request body. Unknown keys are rejected at every level. */
export const chatCompletionRequestSchema = z
  .strictObject({
    model: z.string().min(1),
    messages: z
      .array(
        z.strictObject({
          role: z.enum(['system', 'user', 'assistant']),
          content: z.string(),
        }),
      )
      .min(1)
      .optional(),
    temperature: z.number().min(0).max(2).optional(),
    max_tokens: z.int().min(1).optional(),
    stream: z.boolean().optional(),
    template: z
      .strictObject({
        id: z.string().min(1),
        variables: z.record(z.string(), z.string()).default({}),
      })
      .optional(),
  })
  .refine((body) => (body.messages === undefined) !== (body.template === undefined), {
    error: 'exactly one of "messages" or "template" is required',
  });

export type ChatCompletionRequest = z.infer<typeof chatCompletionRequestSchema>;

/** Domain request before templating; `messages` is empty when a template will supply them. */
export function toChatRequest(body: ChatCompletionRequest): {
  request: ChatRequest;
  template: TemplateRef | undefined;
} {
  return {
    request: {
      model: body.model,
      messages: body.messages ?? [],
      ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
      ...(body.max_tokens === undefined ? {} : { maxTokens: body.max_tokens }),
    },
    template: body.template,
  };
}

interface WireUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

function toWireUsage(usage: Usage): WireUsage {
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.totalTokens,
  };
}

export interface CompletionIdentity {
  id: string;
  /** Unix seconds. */
  created: number;
  /** The alias the client asked for; upstream model ids are reported in headers only. */
  model: string;
}

export function toChatCompletion(identity: CompletionIdentity, res: ChatResponse) {
  return {
    id: identity.id,
    object: 'chat.completion' as const,
    created: identity.created,
    model: identity.model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant' as const, content: res.content },
        finish_reason: res.finishReason,
      },
    ],
    usage: toWireUsage(res.usage),
  };
}

export function toChunk(
  identity: CompletionIdentity,
  delta: { role?: 'assistant'; content?: string },
  finish?: { finishReason: FinishReason; usage: Usage },
) {
  return {
    id: identity.id,
    object: 'chat.completion.chunk' as const,
    created: identity.created,
    model: identity.model,
    choices: [{ index: 0, delta, finish_reason: finish?.finishReason ?? null }],
    ...(finish ? { usage: toWireUsage(finish.usage) } : {}),
  };
}

export function sseEvent(data: unknown): string {
  return `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
}

export const SSE_DONE = sseEvent('[DONE]');
