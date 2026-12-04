import { createHash } from 'node:crypto';
import { UpstreamError, type UpstreamErrorKind } from '../errors.js';
import type { MockProviderConfig } from '../config/index.js';
import {
  makeUsage,
  sleep,
  type ChatChunk,
  type ChatRequest,
  type ChatResponse,
  type Clock,
  type FinishReason,
  type RandomSource,
  type ToolCall,
  type ToolDefinition,
} from '../domain/index.js';
import type { CallContext, Provider } from './provider.js';
import {
  CompletionCounter,
  estimateCompletionTokens,
  estimatePromptTokens,
  estimateTokens,
} from './tokens.js';

const SEGMENT = /\s*\S+/g;
const CALL_MARKER = /(?<![\w-])call:([A-Za-z0-9_-]{1,64})/g;
/** Streamed tool-call arguments are cut into pieces this long, so placeholders get split. */
export const MOCK_ARGUMENT_FRAGMENT = 7;

const FAILURE_STATUS: Partial<Record<UpstreamErrorKind, number>> = {
  rate_limited: 429,
  server: 500,
  auth: 401,
  not_found: 404,
  client: 400,
};

export interface MockProviderDeps {
  clock: Clock;
  random: RandomSource;
}

type Generated =
  | { kind: 'text'; segments: string[]; finishReason: FinishReason }
  | { kind: 'tools'; calls: ToolCall[] };

/**
 * A provider with no network: the reply is derived from the request, token usage uses a
 * deterministic estimate, and latency and failures are configurable so resilience behaviour can
 * be demonstrated and tested without real upstreams.
 *
 * Replies, in order of precedence:
 *
 * 1. The last message is a tool result: a text answer quoting the trailing tool results.
 * 2. `tools` are present, `tool_choice` is not `none`, and a call is due: tool calls, finish
 *    reason `tool_calls`. A call is due for each `call:<name>` marker in the last user message
 *    that names one of the tools (`auto` or `required`); with `required` and no marker, for the
 *    first tool; with a named `tool_choice`, for that tool only. `parallelToolCalls: false`
 *    keeps the first call. Arguments: see `mockArguments`.
 * 3. Otherwise an echo of the last user message, cut at `maxTokens` (which tool calls ignore).
 */
export class MockProvider implements Provider {
  readonly id: string;

  constructor(
    private readonly config: MockProviderConfig,
    private readonly deps: MockProviderDeps,
  ) {
    this.id = config.id;
  }

  async chat(req: ChatRequest, ctx: CallContext): Promise<ChatResponse> {
    await this.beforeCall(ctx.signal);
    const generated = this.generate(req);
    const content = generated.kind === 'text' ? generated.segments.join('') : '';
    const toolCalls = generated.kind === 'tools' ? generated.calls : undefined;
    return {
      content,
      ...(toolCalls ? { toolCalls } : {}),
      finishReason: generated.kind === 'text' ? generated.finishReason : 'tool_calls',
      usage: makeUsage(
        estimatePromptTokens(req.messages, req.tools),
        estimateCompletionTokens({ content, toolCalls }),
      ),
    };
  }

  async *chatStream(req: ChatRequest, ctx: CallContext): AsyncIterable<ChatChunk> {
    await this.beforeCall(ctx.signal);
    const generated = this.generate(req);
    const chunks: ChatChunk[] =
      generated.kind === 'text'
        ? generated.segments.map((content) => ({ type: 'delta', content }))
        : generated.calls.flatMap((call, index) => toolCallChunks(call, index));
    const completion = new CompletionCounter();
    for (const [index, chunk] of chunks.entries()) {
      if (index > 0) await sleep(this.deps.clock, this.config.chunkDelayMs, ctx.signal);
      throwIfAborted(ctx.signal);
      if (index === this.config.streamFailAfterChunks) {
        throw this.injectedFailure();
      }
      if (chunk.type === 'delta') completion.addText(chunk.content);
      else if (chunk.type === 'tool_call_delta') completion.addToolCall(chunk);
      yield chunk;
    }
    yield {
      type: 'done',
      finishReason: generated.kind === 'text' ? generated.finishReason : 'tool_calls',
      usage: makeUsage(estimatePromptTokens(req.messages, req.tools), completion.tokens),
    };
  }

  private async beforeCall(signal: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await sleep(this.deps.clock, this.config.latencyMs, signal);
    if (this.config.failRate > 0 && this.deps.random() < this.config.failRate) {
      throw this.injectedFailure();
    }
  }

  private injectedFailure(): UpstreamError {
    const kind = this.config.failWith;
    const status = FAILURE_STATUS[kind];
    return new UpstreamError(kind, `mock provider "${this.id}": injected ${kind} failure`, {
      ...(status === undefined ? {} : { status }),
      ...(kind === 'rate_limited' ? { retryAfterMs: 1000 } : {}),
    });
  }

  private generate(req: ChatRequest): Generated {
    const results = trailingToolResults(req);
    if (results.length > 0) {
      return this.text(req, `Tool results: ${results.join(' | ')}`);
    }
    const lastUser = req.messages.findLast((message) => message.role === 'user');
    const prompt = lastUser?.content ?? '';
    const tools = dueTools(req, prompt);
    if (tools.length > 0) {
      const prefix = `call_${createHash('sha256').update(JSON.stringify(req.messages)).digest('hex').slice(0, 12)}`;
      return {
        kind: 'tools',
        calls: tools.map((tool, index) => ({
          id: `${prefix}_${index}`,
          name: tool.name,
          arguments: mockArguments(tool, prompt),
        })),
      };
    }
    const echo = prompt.trim();
    return this.text(req, `You said: ${echo.length > 0 ? echo : '(no user message)'}`);
  }

  private text(req: ChatRequest, body: string): Generated {
    const text = `This is a deterministic mock response from ${req.model}. ${body}`;
    // Word-sized segments; every segment except the first keeps its leading whitespace so the
    // concatenation of the streamed deltas is exactly the non-streamed content.
    const all = text.match(SEGMENT) ?? [];
    if (req.maxTokens === undefined) {
      return { kind: 'text', segments: all, finishReason: 'stop' };
    }
    const segments: string[] = [];
    let tokens = 0;
    for (const segment of all) {
      const cost = estimateTokens(segment);
      if (tokens + cost > req.maxTokens) {
        return { kind: 'text', segments, finishReason: 'length' };
      }
      tokens += cost;
      segments.push(segment);
    }
    return { kind: 'text', segments, finishReason: 'stop' };
  }
}

function trailingToolResults(req: ChatRequest): string[] {
  const results: string[] = [];
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    const message = req.messages[i];
    if (message?.role !== 'tool') break;
    results.unshift(message.content);
  }
  return results;
}

function dueTools(req: ChatRequest, prompt: string): ToolDefinition[] {
  const tools = req.tools ?? [];
  const choice = req.toolChoice ?? 'auto';
  if (tools.length === 0 || choice === 'none') return [];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  let due: ToolDefinition[];
  if (typeof choice === 'object') {
    due = tools.filter((tool) => tool.name === choice.name);
  } else {
    due = [...prompt.matchAll(CALL_MARKER)].flatMap((match) => {
      const tool = byName.get(match[1] ?? '');
      return tool ? [tool] : [];
    });
    if (due.length === 0 && choice === 'required') due = tools.slice(0, 1);
  }
  return req.parallelToolCalls === false ? due.slice(0, 1) : due;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Deterministic arguments for `tool` from its JSON schema and the prompt. For each property in
 * `parameters.properties`, in schema order: a `name=value` pair in the prompt (value up to the
 * next whitespace, or a double-quoted JSON string) gives the value, converted to a number or
 * boolean when the property's `type` says so; otherwise a required property (every property
 * when `required` is absent) gets a default: its first `enum` value, else `""`, `0`, `false`,
 * `[]`, `{}` or `null` by `type`. Other properties are left out.
 */
export function mockArguments(tool: ToolDefinition, prompt: string): string {
  const parameters = tool.parameters ?? {};
  const properties = isRecord(parameters.properties) ? parameters.properties : {};
  const required = Array.isArray(parameters.required)
    ? parameters.required.filter((name): name is string => typeof name === 'string')
    : Object.keys(properties);
  const args: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(properties)) {
    const property = isRecord(schema) ? schema : {};
    const explicit = valueFromPrompt(prompt, name);
    if (explicit !== undefined) args[name] = convert(explicit, property.type);
    else if (required.includes(name)) args[name] = defaultValue(property);
  }
  return JSON.stringify(args);
}

function valueFromPrompt(prompt: string, name: string): string | undefined {
  const match = new RegExp(`(?<![\\w-])${escapeRegExp(name)}=("(?:[^"\\\\]|\\\\.)*"|\\S+)`).exec(
    prompt,
  );
  const raw = match?.[1];
  if (raw === undefined) return undefined;
  if (!raw.startsWith('"')) return raw;
  try {
    return JSON.parse(raw) as string;
  } catch {
    return raw;
  }
}

function convert(value: string, type: unknown): unknown {
  if (type === 'integer' || type === 'number') {
    const number = Number(value);
    return value.trim() !== '' && Number.isFinite(number) ? number : value;
  }
  if (type === 'boolean' && (value === 'true' || value === 'false')) return value === 'true';
  return value;
}

function defaultValue(property: Record<string, unknown>): unknown {
  if (Array.isArray(property.enum) && property.enum.length > 0) return property.enum[0];
  switch (property.type) {
    case 'string':
      return '';
    case 'integer':
    case 'number':
      return 0;
    case 'boolean':
      return false;
    case 'array':
      return [];
    case 'object':
      return {};
    default:
      return null;
  }
}

/** The first fragment carries id and name, then the arguments in fixed-size pieces. */
function toolCallChunks(call: ToolCall, index: number): ChatChunk[] {
  const chunks: ChatChunk[] = [
    { type: 'tool_call_delta', index, id: call.id, name: call.name, argumentsDelta: '' },
  ];
  for (let start = 0; start < call.arguments.length; start += MOCK_ARGUMENT_FRAGMENT) {
    chunks.push({
      type: 'tool_call_delta',
      index,
      argumentsDelta: call.arguments.slice(start, start + MOCK_ARGUMENT_FRAGMENT),
    });
  }
  return chunks;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason as Error;
  }
}
