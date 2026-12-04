import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { OpenAiCompatibleProviderConfig } from '../config/index.js';
import {
  makeUsage,
  type ChatChunk,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type FinishReason,
  type ToolCall,
  type ToolCallDelta,
  type Usage,
} from '../domain/index.js';
import { UpstreamError } from '../errors.js';
import {
  parseJson,
  postJson,
  readSse,
  readText,
  summarizeErrorBody,
  type HttpProviderDeps,
} from './http.js';
import type { CallContext, Provider } from './provider.js';
import { CompletionCounter, estimateCompletionTokens, estimatePromptTokens } from './tokens.js';

export type { HttpProviderDeps } from './http.js';

const usageSchema = z.object({
  prompt_tokens: z.number().int().min(0),
  completion_tokens: z.number().int().min(0),
});

/** Some servers send arguments as an object instead of JSON text; both are accepted. */
const argumentsSchema = z.union([z.string(), z.record(z.string(), z.unknown())]).nullish();

const toolCallSchema = z.object({
  id: z.string().nullish(),
  function: z.object({ name: z.string().nullish(), arguments: argumentsSchema }),
});

const toolCallFragmentSchema = z.object({
  index: z.number().int().min(0).nullish(),
  id: z.string().nullish(),
  function: z.object({ name: z.string().nullish(), arguments: argumentsSchema }).nullish(),
});
type ToolCallFragment = z.infer<typeof toolCallFragmentSchema>;

const completionSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullish(),
          tool_calls: z.array(toolCallSchema).nullish(),
        }),
        finish_reason: z.string().nullish(),
      }),
    )
    .min(1),
  usage: z.unknown().optional(),
});

const chunkSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullish(),
            tool_calls: z.array(toolCallFragmentSchema).nullish(),
          })
          .nullish(),
        finish_reason: z.string().nullish(),
      }),
    )
    .nullish(),
  usage: z.unknown().optional(),
});

/**
 * Adapter for `POST {baseUrl}/chat/completions`: OpenAI and the servers that mimic it (Ollama,
 * vLLM, LM Studio, ...). Some of those omit `usage`, in which case it is estimated with the
 * same deterministic tokenizer as the mock provider so quotas still apply.
 */
export class OpenAiCompatibleProvider implements Provider {
  readonly id: string;
  private readonly url: string;
  private readonly label: string;

  constructor(
    readonly config: OpenAiCompatibleProviderConfig,
    readonly apiKey: string | undefined,
    readonly deps: HttpProviderDeps,
  ) {
    this.id = config.id;
    this.url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    this.label = `openai-compatible "${config.id}"`;
  }

  async chat(req: ChatRequest, ctx: CallContext): Promise<ChatResponse> {
    const response = await this.post(req, ctx, false);
    const text = await readText(response, ctx.signal, this.label);
    const parsed = completionSchema.safeParse(parseJson(text, this.label, 'response'));
    if (!parsed.success) {
      throw new UpstreamError('server', `${this.label}: response has an unexpected shape`);
    }
    const choice = parsed.data.choices[0];
    const content = choice?.message.content ?? '';
    const generated = (choice?.message.tool_calls ?? []).map((call): ToolCall => ({
      id: nonEmpty(call.id) ?? newCallId(),
      name: this.requireName(call.function.name),
      arguments: argumentsText(call.function.arguments),
    }));
    // Every generated call is charged, also one dropped because only one was allowed.
    const toolCalls = this.singleCallOnly(req) ? generated.slice(0, 1) : generated;
    return {
      content,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      finishReason: finishReasonFor(choice?.finish_reason, toolCalls.length > 0),
      usage:
        toUsage(parsed.data.usage) ??
        makeUsage(
          estimatePromptTokens(req.messages, this.toolsSent(req)),
          estimateCompletionTokens({ content, toolCalls: generated }),
        ),
    };
  }

  async *chatStream(req: ChatRequest, ctx: CallContext): AsyncGenerator<ChatChunk> {
    const response = await this.post(req, ctx, true);
    // Counted as it streams, not kept: only needed if the upstream reports no usage.
    const completion = new CompletionCounter();
    const calls = new ToolCallIndexer(this.label);
    const singleCallOnly = this.singleCallOnly(req);
    let upstreamFinish: string | undefined;
    let usage: Usage | undefined;
    for await (const event of readSse(response, ctx.signal, this.label)) {
      if (event.data.trim() === '[DONE]') {
        yield {
          type: 'done',
          finishReason: finishReasonFor(upstreamFinish, completion.toolCalls > 0),
          usage:
            usage ??
            makeUsage(estimatePromptTokens(req.messages, this.toolsSent(req)), completion.tokens),
        };
        return;
      }
      const chunk = this.parseChunk(event.data);
      usage = toUsage(chunk.usage) ?? usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) upstreamFinish = choice.finish_reason;
      const delta = choice.delta?.content;
      if (delta) {
        completion.addText(delta);
        yield { type: 'delta', content: delta };
      }
      for (const fragment of choice.delta?.tool_calls ?? []) {
        const toolDelta = calls.next(fragment);
        if (!toolDelta) continue;
        completion.addToolCall(toolDelta);
        if (singleCallOnly && toolDelta.index > 0) continue;
        yield toolDelta;
      }
    }
    // A clean EOF without the terminator is a truncated stream, not a finished one.
    throw new UpstreamError('server', `${this.label}: stream ended before [DONE]`);
  }

  private get emulatesToolChoice(): boolean {
    return this.config.toolChoice === 'emulated';
  }

  /** With `parallel_tool_calls: false` emulated, calls after the first are dropped. */
  private singleCallOnly(req: ChatRequest): boolean {
    return this.emulatesToolChoice && req.parallelToolCalls === false;
  }

  /** The tools the upstream is offered: all of them, unless `tool_choice` is emulated. */
  private toolsSent(req: ChatRequest): ChatRequest['tools'] {
    const choice = req.toolChoice;
    if (!req.tools || !this.emulatesToolChoice || choice === undefined) return req.tools;
    if (choice === 'none') return undefined;
    if (typeof choice === 'object') return req.tools.filter((tool) => tool.name === choice.name);
    return req.tools;
  }

  private requireName(name: string | null | undefined): string {
    if (!name) throw new UpstreamError('server', `${this.label}: tool call without a name`);
    return name;
  }

  private post(req: ChatRequest, ctx: CallContext, stream: boolean): Promise<Response> {
    return postJson({
      deps: this.deps,
      url: this.url,
      headers: {
        accept: stream ? 'text/event-stream' : 'application/json',
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: {
        model: req.model,
        messages: req.messages.map(toWireMessage),
        ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
        ...(req.maxTokens === undefined ? {} : { max_tokens: req.maxTokens }),
        ...(this.emulatesToolChoice ? emulatedToolFields(this.toolsSent(req)) : toolFields(req)),
        stream,
        ...(stream ? { stream_options: { include_usage: true } } : {}),
      },
      signal: ctx.signal,
      label: this.label,
      secrets: this.apiKey ? [this.apiKey] : [],
    });
  }

  private parseChunk(data: string): z.infer<typeof chunkSchema> {
    const json = parseJson(data, this.label, 'stream event');
    if (typeof json === 'object' && json !== null && 'error' in json) {
      // vLLM and others report failures inside an otherwise successful (200) stream.
      const summary = summarizeErrorBody(data, this.apiKey ? [this.apiKey] : []);
      throw new UpstreamError('server', `${this.label}: error event in stream (${summary})`);
    }
    const parsed = chunkSchema.safeParse(json);
    if (!parsed.success) {
      throw new UpstreamError('server', `${this.label}: stream event has an unexpected shape`);
    }
    return parsed.data;
  }
}

/**
 * Turns upstream `delta.tool_calls` fragments into domain `ToolCallDelta`s with dense indexes in
 * order of appearance, each call's first delta carrying its id and name.
 *
 * Upstreams differ: OpenAI sends `index`, and `id` and `name` only on a call's first fragment;
 * some servers repeat `id` and `name` on every fragment; some Ollama versions omit `index` and
 * send each call whole in one fragment. So a fragment continues an earlier call when its
 * `index` is known and it carries no different `id`, or, without `index`, when it carries
 * neither an `id` nor a `name` (it then continues the latest call) or the latest call's `id`.
 * Anything else starts a new call, under a new index: two calls never share one. A missing id
 * is generated; a new call without a name is an upstream error.
 */
export class ToolCallIndexer {
  private readonly byUpstreamIndex = new Map<number, number>();
  private readonly ids: string[] = [];
  private latest = -1;

  constructor(private readonly label: string) {}

  next(fragment: ToolCallFragment): ToolCallDelta | undefined {
    const id = nonEmpty(fragment.id);
    const name = nonEmpty(fragment.function?.name);
    const argumentsDelta = argumentsText(fragment.function?.arguments);
    const upstreamIndex = fragment.index ?? undefined;
    let index: number | undefined;
    if (upstreamIndex !== undefined) {
      const known = this.byUpstreamIndex.get(upstreamIndex);
      if (known !== undefined && (id === undefined || id === this.ids[known])) index = known;
    } else if (this.latest >= 0) {
      const continues = id === undefined ? name === undefined : id === this.ids[this.latest];
      if (continues) index = this.latest;
    }
    if (index === undefined) {
      if (!name) {
        throw new UpstreamError('server', `${this.label}: tool call fragment without a name`);
      }
      index = this.ids.length;
      const callId = id ?? newCallId();
      this.ids.push(callId);
      if (upstreamIndex !== undefined) this.byUpstreamIndex.set(upstreamIndex, index);
      this.latest = index;
      return { type: 'tool_call_delta', index, id: callId, name, argumentsDelta };
    }
    this.latest = index;
    return argumentsDelta ? { type: 'tool_call_delta', index, argumentsDelta } : undefined;
  }
}

/** Upstreams send absent fields as missing, `null` or `""`; all three mean "not given". */
function nonEmpty(value: string | null | undefined): string | undefined {
  return value === null || value === undefined || value === '' ? undefined : value;
}

function newCallId(): string {
  return `call_${randomBytes(12).toString('hex')}`;
}

function argumentsText(value: z.infer<typeof argumentsSchema>): string {
  if (typeof value === 'string') return value;
  return value ? JSON.stringify(value) : '';
}

function toWireMessage(message: ChatMessage): Record<string, unknown> {
  switch (message.role) {
    case 'tool':
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
    case 'assistant':
      if (!message.toolCalls) return { role: 'assistant', content: message.content };
      return {
        role: 'assistant',
        content: message.content === '' ? null : message.content,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        })),
      };
    default:
      return { role: message.role, content: message.content };
  }
}

function wireTools(tools: NonNullable<ChatRequest['tools']>): Record<string, unknown>[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      ...(tool.parameters === undefined ? {} : { parameters: tool.parameters }),
      ...(tool.strict === undefined ? {} : { strict: tool.strict }),
    },
  }));
}

/**
 * For servers that ignore `tool_choice` and `parallel_tool_calls`: neither is sent, and the
 * choice is applied through the tools offered (`toolsSent`). `none` offers none, a named
 * function only that one; `required` cannot be enforced this way and offers all of them.
 * `parallel_tool_calls: false` is applied to the response.
 */
function emulatedToolFields(tools: ChatRequest['tools']): Record<string, unknown> {
  return tools && tools.length > 0 ? { tools: wireTools(tools) } : {};
}

function toolFields(req: ChatRequest): Record<string, unknown> {
  if (!req.tools) return {};
  const choice = req.toolChoice;
  return {
    tools: wireTools(req.tools),
    ...(choice === undefined
      ? {}
      : {
          tool_choice:
            typeof choice === 'string'
              ? choice
              : { type: 'function', function: { name: choice.name } },
        }),
    ...(req.parallelToolCalls === undefined ? {} : { parallel_tool_calls: req.parallelToolCalls }),
  };
}

/**
 * `tool_calls` (and the legacy `function_call`) when calls were made. Some servers (Ollama
 * among them) report `stop` for a turn that ended in tool calls, so calls decide; a
 * `tool_calls` reason without any call is a normal stop.
 */
function finishReasonFor(reason: string | null | undefined, hasToolCalls: boolean): FinishReason {
  switch (reason) {
    case 'length':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    default:
      // `stop`, `tool_calls`, `function_call`, or a server-specific value: the turn ended normally.
      return hasToolCalls ? 'tool_calls' : 'stop';
  }
}

function toUsage(value: unknown): Usage | undefined {
  const parsed = usageSchema.safeParse(value);
  return parsed.success
    ? makeUsage(parsed.data.prompt_tokens, parsed.data.completion_tokens)
    : undefined;
}
