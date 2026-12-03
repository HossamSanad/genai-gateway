import { describe, expect, it } from 'vitest';
import { UpstreamError } from '../../src/errors.js';
import {
  parseRetryAfter,
  postJson,
  readSse,
  readText,
  summarizeErrorBody,
  type UpstreamRequest,
} from '../../src/providers/http.js';
import { ManualClock } from '../helpers/clock.js';

function request(fetch: typeof globalThis.fetch, signal = new AbortController().signal) {
  return {
    deps: { fetch, clock: new ManualClock() },
    url: 'http://upstream.invalid/x',
    headers: {},
    body: {},
    signal,
    label: 'p',
    secrets: ['sk-secret'],
  } satisfies UpstreamRequest;
}

async function upstreamError(promise: Promise<unknown>): Promise<UpstreamError> {
  const error = await promise.catch((e: unknown) => e);
  if (!(error instanceof UpstreamError))
    throw new Error(`expected UpstreamError: ${String(error)}`);
  return error;
}

const failingFetch =
  (error: Error): typeof globalThis.fetch =>
  () =>
    Promise.reject(error);

describe('postJson transport failures', () => {
  it.each([
    ['UND_ERR_HEADERS_TIMEOUT', 'timeout'],
    ['UND_ERR_BODY_TIMEOUT', 'timeout'],
    ['UND_ERR_CONNECT_TIMEOUT', 'timeout'],
    ['ECONNRESET', 'network'],
    ['ENOTFOUND', 'network'],
  ])('classifies undici %s as %s', async (code, kind) => {
    const cause = Object.assign(new Error('socket'), { code });
    const error = await upstreamError(
      postJson(request(failingFetch(new TypeError('fetch failed', { cause })))),
    );
    expect(error.kind).toBe(kind);
    expect(error.message).toBe(`p: request failed (${code})`);
  });

  it('reports a failure without a code as network', async () => {
    const error = await upstreamError(postJson(request(failingFetch(new TypeError('boom')))));
    expect(error).toMatchObject({ kind: 'network', message: 'p: request failed' });
  });

  it('prefers the abort reason over whatever the fetch rejected with', async () => {
    const controller = new AbortController();
    const reason = new Error('mine');
    controller.abort(reason);
    await expect(
      postJson(request(failingFetch(new DOMException('aborted', 'AbortError')), controller.signal)),
    ).rejects.toBe(reason);
  });

  it('falls back to the status alone when the error body is too large', async () => {
    const huge = new Response('x'.repeat(10_000), { status: 502 });
    const error = await upstreamError(postJson(request(() => Promise.resolve(huge))));
    expect(error).toMatchObject({ kind: 'server', status: 502, message: 'p: HTTP 502' });
  });

  it('rethrows an abort that happens while the error body is read', async () => {
    const controller = new AbortController();
    const reason = new Error('mine');
    const body = new ReadableStream<Uint8Array>({
      pull() {
        controller.abort(reason);
        throw new Error('stream torn down');
      },
    });
    await expect(
      postJson(
        request(() => Promise.resolve(new Response(body, { status: 500 })), controller.signal),
      ),
    ).rejects.toBe(reason);
  });
});

describe('body readers', () => {
  const signal = new AbortController().signal;

  it('rejects a body over the byte cap as a server failure', async () => {
    const error = await upstreamError(readText(new Response('x'.repeat(11)), signal, 'p', 10));
    expect(error).toMatchObject({ kind: 'server', message: 'p: response body exceeds 10 bytes' });
  });

  it('rejects a response without a body', async () => {
    const error = await upstreamError(readText(new Response(null), signal, 'p'));
    expect(error.message).toBe('p: response has no body');
  });

  it('reads SSE until the end of the body', async () => {
    const events = [];
    for await (const e of readSse(new Response('data: a\n\ndata: b'), signal, 'p')) events.push(e);
    expect(events).toEqual([
      { event: 'message', data: 'a' },
      { event: 'message', data: 'b' },
    ]);
  });
});

describe('parseRetryAfter', () => {
  const now = Date.UTC(2026, 0, 15, 12, 0, 0);
  const headers = (h: Record<string, string>) => new Headers(h);

  it.each([
    [{}, undefined],
    [{ 'retry-after': '0' }, 0],
    [{ 'retry-after': '1.5' }, 1500],
    [{ 'retry-after': ' 30 ' }, 30_000],
    [{ 'retry-after': '-1' }, undefined],
    [{ 'retry-after': 'Thu, 15 Jan 2026 12:01:00 GMT' }, 60_000],
    [{ 'retry-after': 'Thu, 15 Jan 2026 11:59:00 GMT' }, 0],
    [{ 'retry-after': 'garbage' }, undefined],
    [{ 'retry-after-ms': '250', 'retry-after': '9' }, 250],
    [{ 'retry-after-ms': 'x', 'retry-after': '9' }, 9000],
  ])('%j → %s', (h, expected) => {
    expect(parseRetryAfter(headers(h), now)).toBe(expected);
  });
});

describe('summarizeErrorBody', () => {
  it.each([
    ['{"error":{"type":"t","code":"c","message":"m"}}', 't/c: m'],
    ['{"error":{"message":"only message"}}', 'only message'],
    ['{"error":{"type":"only_type"}}', 'only_type'],
    ['{"error":"plain string"}', 'plain string'],
    ['{"error":{}}', 'unrecognised error body'],
    ['{"detail":"fastapi style"}', 'unrecognised error body'],
    ['[1,2]', 'unrecognised error body'],
    ['  not\n json  ', 'not json'],
    ['', ''],
  ])('%s → %s', (body, expected) => {
    expect(summarizeErrorBody(body, [])).toBe(expected);
  });

  it('redacts configured secrets and anything that looks like a key or token', () => {
    const summary = summarizeErrorBody(
      '{"error":{"message":"key my-own-secret, sk-abcd1234, token ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"}}',
      ['my-own-secret'],
    );
    expect(summary).toBe('key [redacted], [redacted], token [redacted]');
  });
});
