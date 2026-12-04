import { z } from 'zod';
import type { OpenAiCompatibleProviderConfig } from '../config/index.js';
import {
  makeUsage,
  type ChatChunk,
  type ChatRequest,
  type ChatResponse,
  type FinishReason,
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
import { TokenCounter, estimatePromptTokens, estimateTokens } from './tokens.js';

export type { HttpProviderDeps } from './http.js';

const usageSchema = z.object({
  prompt_tokens: z.number().int().min(0),
  completion_tokens: z.number().int().min(0),
});

const completionSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullish() }),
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
        delta: z.object({ content: z.string().nullish() }).nullish(),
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
    return {
      content,
      finishReason: mapFinishReason(choice?.finish_reason),
      usage: toUsage(parsed.data.usage) ?? estimateUsage(req, content),
    };
  }

  async *chatStream(req: ChatRequest, ctx: CallContext): AsyncGenerator<ChatChunk> {
    const response = await this.post(req, ctx, true);
    // Counted as it streams, not kept: only needed if the upstream reports no usage.
    const completion = new TokenCounter();
    let finishReason: FinishReason | undefined;
    let usage: Usage | undefined;
    for await (const event of readSse(response, ctx.signal, this.label)) {
      if (event.data.trim() === '[DONE]') {
        yield {
          type: 'done',
          finishReason: finishReason ?? 'stop',
          usage: usage ?? makeUsage(estimatePromptTokens(req.messages), completion.tokens),
        };
        return;
      }
      const chunk = this.parseChunk(event.data);
      usage = toUsage(chunk.usage) ?? usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = mapFinishReason(choice.finish_reason);
      const delta = choice.delta?.content;
      if (delta) {
        completion.add(delta);
        yield { type: 'delta', content: delta };
      }
    }
    // A clean EOF without the terminator is a truncated stream, not a finished one.
    throw new UpstreamError('server', `${this.label}: stream ended before [DONE]`);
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
        messages: req.messages.map(({ role, content }) => ({ role, content })),
        ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
        ...(req.maxTokens === undefined ? {} : { max_tokens: req.maxTokens }),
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

function mapFinishReason(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case 'length':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    default:
      // `stop`, `tool_calls`, `function_call`, or a server-specific value: the turn ended normally.
      return 'stop';
  }
}

function toUsage(value: unknown): Usage | undefined {
  const parsed = usageSchema.safeParse(value);
  return parsed.success
    ? makeUsage(parsed.data.prompt_tokens, parsed.data.completion_tokens)
    : undefined;
}

function estimateUsage(req: ChatRequest, completion: string): Usage {
  return makeUsage(estimatePromptTokens(req.messages), estimateTokens(completion));
}
