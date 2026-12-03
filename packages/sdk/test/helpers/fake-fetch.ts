/** A scripted `fetch` for unit tests: no sockets, every request recorded. */

export interface RecordedRequest {
  url: string;
  init: RequestInit;
  headers: Headers;
  signal: AbortSignal;
  body: unknown;
}

export type Handler = (request: RecordedRequest, index: number) => Response | Promise<Response>;

export interface FakeFetch {
  fetch: typeof globalThis.fetch;
  requests: RecordedRequest[];
}

/** Answers request `i` with `handlers[i]` (the last one repeats). */
export function fakeFetch(...handlers: Handler[]): FakeFetch {
  const requests: RecordedRequest[] = [];
  const fetch = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const signal = init.signal ?? new AbortController().signal;
    const request: RecordedRequest = {
      url: String(input instanceof Request ? input.url : input),
      init,
      headers: new Headers(init.headers),
      signal,
      body: typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
    const index = requests.length;
    requests.push(request);
    const handler = handlers[Math.min(index, handlers.length - 1)];
    if (!handler) throw new Error('no handler');
    return Promise.resolve().then(() => handler(request, index));
  };
  return { fetch: fetch, requests };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function envelope(
  code: string,
  status: number,
  headers: Record<string, string> = {},
  message = `${code} happened`,
): Response {
  return json({ error: { type: 'x', code, message, request_id: 'req-1' } }, status, {
    'x-request-id': 'req-1',
    ...headers,
  });
}

/** Rejects like undici does when the connection is refused. */
export function connectionRefused(): Promise<Response> {
  const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), {
    code: 'ECONNREFUSED',
  });
  return Promise.reject(new TypeError('fetch failed', { cause }));
}

/** Never answers; rejects with the signal's reason when the request is aborted. */
export function hang(request: RecordedRequest): Promise<Response> {
  return new Promise((_resolve, reject) => {
    request.signal.addEventListener('abort', () => {
      reject(request.signal.reason as Error);
    });
  });
}

export const COMPLETION = {
  id: 'chatcmpl-req-1',
  object: 'chat.completion',
  created: 1,
  model: 'default',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

export function chunk(content: string | undefined, finish?: 'stop' | 'length'): string {
  return JSON.stringify({
    id: 'chatcmpl-req-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'default',
    choices: [
      {
        index: 0,
        delta: content === undefined ? {} : { content },
        finish_reason: finish ?? null,
      },
    ],
    ...(finish ? { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } } : {}),
  });
}

/** A response body the test feeds by hand; records whether the client cancelled it. */
export class ControlledBody {
  readonly stream: ReadableStream<Uint8Array>;
  cancelled = false;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private readonly encoder = new TextEncoder();

  constructor() {
    this.stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
      cancel: () => {
        this.cancelled = true;
      },
    });
  }

  push(text: string): void {
    this.controller.enqueue(this.encoder.encode(text));
  }

  close(): void {
    this.controller.close();
  }

  error(reason: unknown): void {
    this.controller.error(reason);
  }
}

export function sse(
  body: ReadableStream<Uint8Array> | string,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', ...headers },
  });
}

/** Lets pending promise callbacks run. */
export function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
