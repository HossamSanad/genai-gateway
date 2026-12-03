import { APIPromise, type WithMeta } from './api-promise.js';
import { Call } from './call.js';
import { abortable, sleep, systemClock, type Clock, type RandomSource } from './clock.js';
import { parseEnvelope, parseJson, toApiError, type ErrorContext } from './envelope.js';
import {
  GatewayAbortError,
  type GatewayApiError,
  GatewayConnectionError,
  GatewayError,
  GatewayProtocolError,
} from './errors.js';
import { readMeta } from './meta.js';
import {
  DEFAULT_RETRY_POLICY,
  isRetryableStatus,
  retryDelay,
  type RetryOptions,
  type RetryPolicy,
} from './retry.js';
import { ChatCompletionStream } from './stream.js';
import type {
  ChatCompletion,
  ChatCompletionCreateParams,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
  ModelList,
} from './types.js';

export interface GatewayClientOptions {
  /** The gateway's root URL, e.g. `http://localhost:8080` (the client appends `/v1/...`). */
  baseUrl: string;
  apiKey: string;
  /** Defaults to the global `fetch`. */
  fetch?: typeof globalThis.fetch;
  /**
   * Per attempt: until the response headers arrive and, for a non-streamed response, its whole
   * body; for a stream, the longest wait for the next chunk. Default 120000.
   */
  timeoutMs?: number;
  /** Retries after a retryable failure (see README). Default 2. */
  maxRetries?: number;
  retry?: RetryOptions;
  /** Sent with every request, e.g. a `traceparent` or a static `x-request-id` prefix scheme. */
  headers?: Readonly<Record<string, string>>;
  /** For deterministic tests: time source for timeouts and backoff. */
  clock?: Clock;
  /** For deterministic tests: jitter source, a float in [0, 1). */
  random?: RandomSource;
}

/** Overrides for one call. */
export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRetries?: number;
  /** Merged over the client's headers; `authorization` cannot be overridden. */
  headers?: Readonly<Record<string, string>>;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RETRIES = 2;
const API_KEY = /^[\x21-\x7e]+$/;

interface RequestSpec {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  accept: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isChatCompletion(value: unknown): value is ChatCompletion {
  return isRecord(value) && value.object === 'chat.completion' && Array.isArray(value.choices);
}

function isModelList(value: unknown): value is ModelList {
  return isRecord(value) && value.object === 'list' && Array.isArray(value.data);
}

function checkCount(name: string, value: number, allowInfinity: boolean): number {
  const valid = allowInfinity ? value > 0 : Number.isSafeInteger(value) && value >= 0;
  if (!valid) throw new RangeError(`${name} is out of range: ${value}`);
  return value;
}

/** Why a fetch failed without a response, in words that never include request headers. */
function describeNetworkFailure(error: unknown): string {
  if (!(error instanceof Error)) return 'network error';
  const cause: unknown = error.cause;
  if (isRecord(cause) && typeof cause.code === 'string') return cause.code;
  return error.message;
}

/** @internal The HTTP layer shared by the resource classes; not part of the public API. */
export class Transport {
  readonly #baseUrl: string;
  readonly #origin: string;
  readonly #apiKey: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #retry: RetryPolicy;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #clock: Clock;
  readonly #random: RandomSource;

  constructor(options: GatewayClientOptions) {
    // Messages never include the key, in case it ends up in logs.
    if (typeof options.apiKey !== 'string' || !API_KEY.test(options.apiKey)) {
      throw new TypeError('apiKey must be a non-empty string of printable ASCII characters.');
    }
    const url = new URL(options.baseUrl);
    if (url.username !== '' || url.password !== '') {
      throw new TypeError('baseUrl must not contain credentials; pass apiKey instead.');
    }
    this.#baseUrl = url.href.replace(/\/+$/, '');
    this.#origin = url.origin;
    this.#apiKey = options.apiKey;
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new TypeError('No fetch implementation available; pass options.fetch.');
    }
    this.#fetch = fetchImpl;
    this.#timeoutMs = checkCount('timeoutMs', options.timeoutMs ?? DEFAULT_TIMEOUT_MS, true);
    this.#maxRetries = checkCount('maxRetries', options.maxRetries ?? DEFAULT_MAX_RETRIES, false);
    this.#retry = { ...DEFAULT_RETRY_POLICY, ...options.retry };
    this.#headers = { ...options.headers };
    this.#clock = options.clock ?? systemClock;
    this.#random = options.random ?? Math.random;
  }

  /** Removes the API key from text that did not originate here (server messages, causes). */
  readonly redact = (text: string): string => text.split(this.#apiKey).join('[REDACTED]');

  json<T>(
    spec: RequestSpec,
    options: RequestOptions,
    isValid: (value: unknown) => value is T,
  ): Promise<WithMeta<T>> {
    return this.#execute(spec, options, async (response, call) => {
      let text: string;
      try {
        text = await abortable(response.text(), call.signal);
      } catch (error) {
        // The gateway has answered (and may have charged): a body cut off now is not retried.
        throw call.classify(
          error,
          (cause) =>
            new GatewayConnectionError(
              'The connection was lost while reading the response.',
              call.attempt,
              {
                cause,
              },
            ),
        );
      } finally {
        call.end();
      }
      const data = parseJson(text);
      if (!isValid(data)) {
        throw new GatewayProtocolError(
          `The gateway's response to ${spec.path} has an unexpected shape.`,
        );
      }
      return data;
    });
  }

  stream(spec: RequestSpec, options: RequestOptions): Promise<WithMeta<ChatCompletionStream>> {
    return this.#execute(spec, options, (response, call) => {
      const type = response.headers.get('content-type') ?? '';
      if (!response.body || !type.toLowerCase().startsWith('text/event-stream')) {
        throw new GatewayProtocolError(`Expected an event stream, got "${type}".`);
      }
      // From here on, the timeout is the stream's idle timeout, run by the stream per read.
      call.stopTimer();
      const errorContext = (): ErrorContext => ({
        status: response.status,
        headers: response.headers,
        attempts: call.attempt,
        now: this.#clock.now(),
        redact: this.redact,
      });
      return Promise.resolve(new ChatCompletionStream(response.body, call, errorContext));
    });
  }

  /**
   * Sends the request, retrying failures that happened before any response data was used:
   * connection failures before the response headers, and retryable error statuses. Once a
   * success response is handed to `onSuccess`, nothing is retried.
   */
  async #execute<T>(
    spec: RequestSpec,
    options: RequestOptions,
    onSuccess: (response: Response, call: Call) => Promise<T>,
  ): Promise<WithMeta<T>> {
    const timeoutMs = checkCount('timeoutMs', options.timeoutMs ?? this.#timeoutMs, true);
    const maxRetries = checkCount('maxRetries', options.maxRetries ?? this.#maxRetries, false);
    const url = `${this.#baseUrl}${spec.path}`;
    const init = {
      method: spec.method,
      headers: this.#requestHeaders(spec, options),
      ...(spec.body === undefined ? {} : { body: JSON.stringify(spec.body) }),
      // A redirect is a misconfigured base URL; following it would resend the key elsewhere.
      redirect: 'manual',
    } satisfies RequestInit;

    for (let attempt = 1; ; attempt++) {
      const call = new Call(options.signal, timeoutMs, attempt, this.#clock);
      let response: Response;
      try {
        response = await abortable(this.#fetch(url, { ...init, signal: call.signal }), call.signal);
      } catch (error) {
        call.end();
        const failure = call.classify(
          error,
          (cause) =>
            new GatewayConnectionError(
              `Could not reach the gateway at ${this.#origin} (${this.redact(describeNetworkFailure(cause))}).`,
              attempt,
              { cause },
            ),
        );
        // A connection lost before the response headers is retried: the gateway aborts a request
        // whose client went away and charges at most its prompt tokens.
        if (failure instanceof GatewayConnectionError && attempt <= maxRetries) {
          await this.#backoff(attempt - 1, undefined, options.signal, failure);
          continue;
        }
        throw failure;
      }

      if (response.ok) {
        try {
          const data = await onSuccess(response, call);
          return { data, meta: readMeta(response.status, response.headers, attempt) };
        } catch (error) {
          call.abort('released');
          call.end();
          response.body?.cancel().catch(() => undefined);
          throw error;
        }
      }

      const failure = await this.#readError(response, call);
      if (!isRetryableStatus(failure.status) || attempt > maxRetries) throw failure;
      await this.#backoff(attempt - 1, failure.retryAfterMs, options.signal, failure);
    }
  }

  async #readError(response: Response, call: Call): Promise<GatewayApiError> {
    let text = '';
    try {
      text = await abortable(response.text(), call.signal);
    } catch (error) {
      const failure = call.classify(error, () => new GatewayError('unreadable error body'));
      if (failure instanceof GatewayAbortError) throw failure;
      // Timed out or cut off: the status alone still describes the failure.
    } finally {
      call.end();
    }
    const context: ErrorContext = {
      status: response.status,
      headers: response.headers,
      attempts: call.attempt,
      now: this.#clock.now(),
      redact: this.redact,
    };
    return toApiError(context, parseEnvelope(parseJson(text)), false);
  }

  /** Waits before retry `retry`, or throws `failure` when the server's wait is too long. */
  async #backoff(
    retry: number,
    retryAfterMs: number | undefined,
    signal: AbortSignal | undefined,
    failure: GatewayError,
  ): Promise<void> {
    const delay = retryDelay(retry, this.#retry, this.#random, retryAfterMs);
    if (delay === undefined) throw failure;
    try {
      await sleep(this.#clock, delay, signal);
    } catch {
      throw new GatewayAbortError({ cause: signal?.reason });
    }
  }

  #requestHeaders(spec: RequestSpec, options: RequestOptions): Headers {
    const headers = new Headers({ ...this.#headers, ...options.headers });
    headers.set('accept', spec.accept);
    if (spec.body !== undefined) headers.set('content-type', 'application/json');
    headers.set('authorization', `Bearer ${this.#apiKey}`);
    return headers;
  }
}

export class ChatCompletions {
  readonly #transport: Transport;

  /** @internal */
  constructor(transport: Transport) {
    this.#transport = transport;
  }

  /**
   * Creates a chat completion. With `stream: true` the promise resolves, once the gateway has
   * accepted the request, to a `ChatCompletionStream`; otherwise to the `ChatCompletion`.
   */
  create(
    body: ChatCompletionCreateParamsNonStreaming,
    options?: RequestOptions,
  ): APIPromise<ChatCompletion>;
  create(
    body: ChatCompletionCreateParamsStreaming,
    options?: RequestOptions,
  ): APIPromise<ChatCompletionStream>;
  create(
    body: ChatCompletionCreateParams,
    options?: RequestOptions,
  ): APIPromise<ChatCompletion | ChatCompletionStream>;
  create(
    body: ChatCompletionCreateParams,
    options: RequestOptions = {},
  ): APIPromise<ChatCompletion | ChatCompletionStream> {
    const path = '/v1/chat/completions';
    if (body.stream === true) {
      return new APIPromise<ChatCompletion | ChatCompletionStream>(
        this.#transport.stream(
          { method: 'POST', path, body, accept: 'text/event-stream' },
          options,
        ),
      );
    }
    return new APIPromise<ChatCompletion | ChatCompletionStream>(
      this.#transport.json(
        { method: 'POST', path, body, accept: 'application/json' },
        options,
        isChatCompletion,
      ),
    );
  }
}

export class Models {
  readonly #transport: Transport;

  /** @internal */
  constructor(transport: Transport) {
    this.#transport = transport;
  }

  /** The model aliases this API key may use. */
  list(options: RequestOptions = {}): APIPromise<ModelList> {
    return new APIPromise(
      this.#transport.json(
        { method: 'GET', path: '/v1/models', accept: 'application/json' },
        options,
        isModelList,
      ),
    );
  }
}

/**
 * Client for genai-gateway's HTTP API.
 *
 * ```ts
 * const client = new GatewayClient({ baseUrl: 'http://localhost:8080', apiKey });
 * const completion = await client.chat.completions.create({ model: 'default', messages });
 * ```
 */
export class GatewayClient {
  readonly chat: { readonly completions: ChatCompletions };
  readonly models: Models;

  constructor(options: GatewayClientOptions) {
    const transport = new Transport(options);
    this.chat = { completions: new ChatCompletions(transport) };
    this.models = new Models(transport);
  }
}
