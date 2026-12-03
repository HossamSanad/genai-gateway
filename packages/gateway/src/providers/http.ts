import type { Clock } from '../domain/index.js';
import { UpstreamError, upstreamKindForStatus } from '../errors.js';
import { DEFAULT_MAX_SSE_EVENT_SIZE, SseParser, type SseEvent } from './sse.js';

/** Dependencies of the HTTP adapters. */
export interface HttpProviderDeps {
  /** Injected so adapter tests can target local fake upstream servers. */
  fetch: typeof globalThis.fetch;
  /** Resolves `retry-after` HTTP-dates. */
  clock: Clock;
}

/** Cap on a non-streamed response body; a chat completion is far smaller. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** How much of an error body is read to build the log summary; the rest is discarded. */
const MAX_ERROR_BODY_BYTES = 4096;
const MAX_SUMMARY_LENGTH = 200;

/** undici error codes that mean "too slow" rather than "unreachable". */
const TIMEOUT_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ETIMEDOUT',
]);

export interface UpstreamRequest {
  deps: HttpProviderDeps;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
  /** Prefix for error messages, e.g. `anthropic "claude"`. */
  label: string;
  /** Values that must never appear in an error summary (the API key). */
  secrets: readonly string[];
}

/**
 * POSTs JSON and returns the response if its status is 2xx. Any other outcome is thrown as an
 * `UpstreamError`, except an abort of `signal`, which is rethrown as the signal's reason so the
 * router can tell a client disconnect from its own attempt timeout.
 */
export async function postJson(request: UpstreamRequest): Promise<Response> {
  const { deps, signal, label } = request;
  let response: Response;
  try {
    response = await deps.fetch(request.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...request.headers },
      body: JSON.stringify(request.body),
      signal,
      // Never follow a redirect: it could carry the credential header to another host.
      redirect: 'manual',
    });
  } catch (error) {
    throw transportFailure(error, signal, `${label}: request failed`);
  }
  if (response.ok) return response;

  const status = response.status;
  const summary = await readErrorSummary(response, signal, request.secrets);
  const retryAfterMs = parseRetryAfter(response.headers, deps.clock.now());
  throw new UpstreamError(
    upstreamKindForStatus(status),
    `${label}: HTTP ${status}${summary ? ` (${summary})` : ''}`,
    { status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
  );
}

/** Reads a whole (non-streamed) body as text, bounded by `maxBytes`. */
export async function readText(
  response: Response,
  signal: AbortSignal,
  label: string,
  maxBytes = MAX_RESPONSE_BYTES,
): Promise<string> {
  const reader = bodyReader(response, label);
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  let finished = false;
  try {
    for (;;) {
      const chunk = await readChunk(reader, signal, label);
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        throw new UpstreamError('server', `${label}: response body exceeds ${maxBytes} bytes`);
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    finished = true;
    return text + decoder.decode();
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
  }
}

/**
 * Yields the server-sent events of a streamed response. Ending the iteration early (consumer
 * `return`, a thrown parse error) cancels the body, which closes the upstream connection.
 */
export async function* readSse(
  response: Response,
  signal: AbortSignal,
  label: string,
  maxEventSize = DEFAULT_MAX_SSE_EVENT_SIZE,
): AsyncGenerator<SseEvent> {
  const reader = bodyReader(response, label);
  const parser = new SseParser({ maxEventSize, label });
  let finished = false;
  try {
    for (;;) {
      const chunk = await readChunk(reader, signal, label);
      if (chunk.done) break;
      yield* parser.push(chunk.value);
    }
    finished = true;
    yield* parser.end();
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
  }
}

/** Parses JSON from an upstream, mapping a syntax error to a `server` failure. */
export function parseJson(text: string, label: string, what: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new UpstreamError('server', `${label}: ${what} is not valid JSON`, { cause: error });
  }
}

function bodyReader(response: Response, label: string): ReadableStreamDefaultReader<Uint8Array> {
  if (!response.body) {
    throw new UpstreamError('server', `${label}: response has no body`);
  }
  return response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
}

async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  label: string,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']> {
  try {
    return await reader.read();
  } catch (error) {
    throw transportFailure(error, signal, `${label}: connection lost while reading the response`);
  }
}

/**
 * Classifies a fetch or body-read failure. An aborted signal wins over whatever error the abort
 * produced, so the caller sees exactly the reason it aborted with.
 */
function transportFailure(error: unknown, signal: AbortSignal, message: string): unknown {
  if (signal.aborted) return signal.reason;
  if (error instanceof UpstreamError) return error;
  const code = errorCode(error);
  const kind = code !== undefined && TIMEOUT_CODES.has(code) ? 'timeout' : 'network';
  return new UpstreamError(kind, code === undefined ? message : `${message} (${code})`, {
    cause: error,
  });
}

/** The first `code` along the `cause` chain; undici nests the socket error under `fetch failed`. */
function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Parses `retry-after-ms` (sent by OpenAI) or `retry-after` (delta-seconds or an HTTP-date) into
 * milliseconds from `now`. Returns undefined when absent or unparseable.
 */
export function parseRetryAfter(headers: Headers, now: number): number | undefined {
  const millis = headers.get('retry-after-ms')?.trim();
  if (millis && /^\d+(\.\d+)?$/.test(millis)) return Math.ceil(Number(millis));
  const value = headers.get('retry-after')?.trim();
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  // An HTTP-date always names a weekday or month; this keeps Date.parse from accepting "-1".
  if (!/[A-Za-z]/.test(value)) return undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * A short, log-safe description of an upstream error body: the provider's error type/code and a
 * truncated message, with anything that looks like a credential removed. The body itself is
 * never surfaced, and at most MAX_ERROR_BODY_BYTES of it are read.
 */
async function readErrorSummary(
  response: Response,
  signal: AbortSignal,
  secrets: readonly string[],
): Promise<string> {
  let text: string;
  try {
    text = await readText(response, signal, '', MAX_ERROR_BODY_BYTES);
  } catch {
    if (signal.aborted) throw signal.reason;
    // Too large or unreadable: the status alone has to do.
    return '';
  }
  return summarizeErrorBody(text, secrets);
}

export function summarizeErrorBody(text: string, secrets: readonly string[]): string {
  let summary: string;
  try {
    const parsed = JSON.parse(text) as unknown;
    summary = describeErrorObject(parsed) ?? 'unrecognised error body';
  } catch {
    summary = text.replace(/\s+/g, ' ').trim();
  }
  for (const secret of secrets) {
    if (secret) summary = summary.split(secret).join('[redacted]');
  }
  summary = summary.replace(/\b(sk-[A-Za-z0-9_-]{4,}|[A-Za-z0-9_-]{32,})/g, '[redacted]');
  return summary.length > MAX_SUMMARY_LENGTH ? `${summary.slice(0, MAX_SUMMARY_LENGTH)}…` : summary;
}

function describeErrorObject(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const error = (value as { error?: unknown }).error;
  if (typeof error === 'string') return error;
  if (typeof error !== 'object' || error === null) return undefined;
  const { type, code, message } = error as Record<string, unknown>;
  const tags = [type, code].filter((tag) => typeof tag === 'string' && tag.length > 0);
  const head = tags.join('/');
  if (typeof message !== 'string' || message.length === 0) return head || undefined;
  return head ? `${head}: ${message}` : message;
}
