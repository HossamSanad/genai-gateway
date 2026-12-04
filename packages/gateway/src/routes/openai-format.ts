import { z } from 'zod';
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  FinishReason,
  TemplateRef,
  ToolCallDelta,
  ToolChoice,
  Usage,
} from '../domain/index.js';

/** Most tools one request may define; the same limit as OpenAI's. */
export const MAX_TOOLS = 128;
/** Longest tool call id accepted in history. Upstream ids are far shorter. */
export const MAX_TOOL_CALL_ID_LENGTH = 256;

const toolName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/, {
  error: 'must be 1 to 64 characters, each a-z, A-Z, 0-9, _ or -',
});

const toolCallSchema = z.strictObject({
  id: z.string().min(1).max(MAX_TOOL_CALL_ID_LENGTH),
  type: z.literal('function'),
  function: z.strictObject({ name: toolName, arguments: z.string() }),
});

const messageSchema = z.discriminatedUnion(
  'role',
  [
    z.strictObject({ role: z.literal('system'), content: z.string() }),
    z.strictObject({ role: z.literal('user'), content: z.string() }),
    z.strictObject({
      role: z.literal('assistant'),
      content: z.string().nullish(),
      tool_calls: z.array(toolCallSchema).min(1).optional(),
    }),
    z.strictObject({
      role: z.literal('tool'),
      tool_call_id: z.string().min(1).max(MAX_TOOL_CALL_ID_LENGTH),
      content: z.string(),
    }),
  ],
  { error: 'role must be "system", "user", "assistant" or "tool"' },
);

const toolSchema = z.strictObject({
  type: z.literal('function'),
  function: z.strictObject({
    name: toolName,
    description: z.string().optional(),
    parameters: z
      .record(z.string(), z.unknown())
      .refine((schema) => schema.type === undefined || schema.type === 'object', {
        error: 'must be a JSON Schema of type "object"',
      })
      .optional(),
    strict: z.boolean().optional(),
  }),
});

const toolChoiceSchema = z.union(
  [
    z.enum(['auto', 'none', 'required']),
    z.strictObject({ type: z.literal('function'), function: z.strictObject({ name: toolName }) }),
  ],
  {
    error: 'must be "auto", "none", "required" or {"type": "function", "function": {"name": ...}}',
  },
);

type WireMessage = z.infer<typeof messageSchema>;
type WireTool = z.infer<typeof toolSchema>;

function isJsonObjectText(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * Rules across messages, as OpenAI applies them: an assistant message needs text or tool calls;
 * a call's arguments are a JSON object; call ids are unique within a message; each `tool`
 * message answers, once, a call of the assistant message right before it (other `tool` messages
 * may come between); and every call is answered before the next non-`tool` message. Messages
 * name the offending field and never echo client values.
 */
function checkMessages(messages: readonly WireMessage[], ctx: z.RefinementCtx): void {
  let open: { at: number; answered: Map<string, boolean> } | undefined;
  const closeOpen = (): void => {
    if (!open) return;
    let j = 0;
    for (const answered of open.answered.values()) {
      if (!answered) {
        ctx.addIssue({
          code: 'custom',
          path: ['messages', open.at, 'tool_calls', j, 'id'],
          message: 'no tool message answers this tool call',
        });
      }
      j += 1;
    }
    open = undefined;
  };
  for (const [i, message] of messages.entries()) {
    if (message.role === 'tool') {
      const answered = open?.answered.get(message.tool_call_id);
      if (answered === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['messages', i, 'tool_call_id'],
          message: 'does not match a tool call of the preceding assistant message',
        });
      } else if (answered) {
        ctx.addIssue({
          code: 'custom',
          path: ['messages', i, 'tool_call_id'],
          message: 'answers a tool call that an earlier tool message already answered',
        });
      } else {
        open?.answered.set(message.tool_call_id, true);
      }
      continue;
    }
    closeOpen();
    if (message.role !== 'assistant') continue;
    if ((message.content ?? null) === null && message.tool_calls === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['messages', i],
        message: 'an assistant message needs content or tool_calls',
      });
    }
    if (message.tool_calls === undefined) continue;
    const answered = new Map<string, boolean>();
    for (const [j, call] of message.tool_calls.entries()) {
      if (answered.has(call.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['messages', i, 'tool_calls', j, 'id'],
          message: 'duplicates the id of another tool call in this message',
        });
      }
      answered.set(call.id, false);
      if (!isJsonObjectText(call.function.arguments)) {
        ctx.addIssue({
          code: 'custom',
          path: ['messages', i, 'tool_calls', j, 'function', 'arguments'],
          message: 'must be a JSON object encoded as a string',
        });
      }
    }
    open = { at: i, answered };
  }
  closeOpen();
}

function checkTools(
  body: {
    tools?: WireTool[];
    tool_choice?: z.infer<typeof toolChoiceSchema>;
    parallel_tool_calls?: boolean;
  },
  ctx: z.RefinementCtx,
): void {
  if (body.tools === undefined) {
    for (const key of ['tool_choice', 'parallel_tool_calls'] as const) {
      if (body[key] !== undefined) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'requires "tools"' });
      }
    }
    return;
  }
  const seen = new Set<string>();
  for (const [i, tool] of body.tools.entries()) {
    if (seen.has(tool.function.name)) {
      ctx.addIssue({
        code: 'custom',
        path: ['tools', i, 'function', 'name'],
        message: 'duplicates the name of an earlier tool',
      });
    }
    seen.add(tool.function.name);
  }
  const choice = body.tool_choice;
  if (typeof choice === 'object' && !seen.has(choice.function.name)) {
    ctx.addIssue({
      code: 'custom',
      path: ['tool_choice', 'function', 'name'],
      message: 'is not the name of a tool in "tools"',
    });
  }
}

/** The OpenAI-compatible request body. Unknown keys are rejected at every level. */
export const chatCompletionRequestSchema = z
  .strictObject({
    model: z.string().min(1),
    messages: z.array(messageSchema).min(1).optional(),
    temperature: z.number().min(0).max(2).optional(),
    max_tokens: z.int().min(1).optional(),
    stream: z.boolean().optional(),
    /**
     * Accepted because OpenAI clients send it; the final chunk of every stream carries usage
     * whatever `include_usage` says.
     */
    stream_options: z.strictObject({ include_usage: z.boolean().optional() }).optional(),
    tools: z
      .array(toolSchema)
      .min(1)
      .max(MAX_TOOLS, { error: `must not define more than ${MAX_TOOLS} tools` })
      .optional(),
    tool_choice: toolChoiceSchema.optional(),
    parallel_tool_calls: z.boolean().optional(),
    template: z
      .strictObject({
        id: z.string().min(1),
        variables: z.record(z.string(), z.string()).default({}),
      })
      .optional(),
  })
  .refine((body) => (body.messages === undefined) !== (body.template === undefined), {
    error: 'exactly one of "messages" or "template" is required',
  })
  .superRefine((body, ctx) => {
    if (body.stream_options !== undefined && body.stream !== true) {
      // As OpenAI: stream options without a stream are a client mistake.
      ctx.addIssue({
        code: 'custom',
        path: ['stream_options'],
        message: 'requires "stream": true',
      });
    }
    if (body.messages) checkMessages(body.messages, ctx);
    checkTools(body, ctx);
  });

export type ChatCompletionRequest = z.infer<typeof chatCompletionRequestSchema>;

function toChatMessage(message: WireMessage): ChatMessage {
  switch (message.role) {
    case 'tool':
      return { role: 'tool', toolCallId: message.tool_call_id, content: message.content };
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content ?? '',
        ...(message.tool_calls
          ? {
              toolCalls: message.tool_calls.map((call) => ({
                id: call.id,
                name: call.function.name,
                arguments: call.function.arguments,
              })),
            }
          : {}),
      };
    default:
      return { role: message.role, content: message.content };
  }
}

function toToolChoice(choice: z.infer<typeof toolChoiceSchema>): ToolChoice {
  return typeof choice === 'string' ? choice : { name: choice.function.name };
}

/** Domain request before templating; `messages` is empty when a template will supply them. */
export function toChatRequest(body: ChatCompletionRequest): {
  request: ChatRequest;
  template: TemplateRef | undefined;
} {
  return {
    request: {
      model: body.model,
      messages: (body.messages ?? []).map(toChatMessage),
      ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
      ...(body.max_tokens === undefined ? {} : { maxTokens: body.max_tokens }),
      ...(body.tools === undefined
        ? {}
        : {
            tools: body.tools.map(({ function: tool }) => ({
              name: tool.name,
              ...(tool.description === undefined ? {} : { description: tool.description }),
              ...(tool.parameters === undefined ? {} : { parameters: tool.parameters }),
              ...(tool.strict === undefined ? {} : { strict: tool.strict }),
            })),
          }),
      ...(body.tool_choice === undefined ? {} : { toolChoice: toToolChoice(body.tool_choice) }),
      ...(body.parallel_tool_calls === undefined
        ? {}
        : { parallelToolCalls: body.parallel_tool_calls }),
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
  const toolCalls = res.toolCalls?.map((call) => ({
    id: call.id,
    type: 'function' as const,
    function: { name: call.name, arguments: call.arguments },
  }));
  return {
    id: identity.id,
    object: 'chat.completion' as const,
    created: identity.created,
    model: identity.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant' as const,
          // OpenAI reports `null`, not `""`, when the model only called tools.
          content: toolCalls && res.content === '' ? null : res.content,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: res.finishReason,
      },
    ],
    usage: toWireUsage(res.usage),
  };
}

/** OpenAI's streamed tool-call fragment: id, type and name only on a call's first fragment. */
export function toWireToolCallDelta(delta: ToolCallDelta) {
  const first = delta.id !== undefined;
  return {
    index: delta.index,
    ...(first ? { id: delta.id, type: 'function' as const } : {}),
    function: {
      ...(delta.name === undefined ? {} : { name: delta.name }),
      arguments: delta.argumentsDelta,
    },
  };
}

export function toChunk(
  identity: CompletionIdentity,
  delta: {
    role?: 'assistant';
    content?: string;
    tool_calls?: ReturnType<typeof toWireToolCallDelta>[];
  },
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
