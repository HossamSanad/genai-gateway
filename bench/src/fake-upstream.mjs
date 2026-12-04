// A fake OpenAI-compatible upstream for benchmarks: POST /v1/chat/completions, streamed or not.
// Behaviour is chosen per request by the `model` field, which names a profile from the JSON
// configuration passed as the first argument. No network beyond 127.0.0.1, no API keys.
//
//   node src/fake-upstream.mjs '{"port":0,"workers":2,"profiles":{"fast":{}}}'
//
// Profile fields (all optional):
//   latencyMs        delay before the response (non-streamed) or before the first chunk (streamed)
//   completionWords  words in a non-streamed completion (default 64)
//   echo             prepend the last user message to the completion (exercises unmasking)
//   chunks           content chunks in a stream (default 50)
//   chunkIntervalMs  delay between chunks (default 20); 0 sends as fast as the socket accepts
//   chunkChars       filler characters per chunk (default: a short word)
//   chunkText        exact text of every chunk instead of ` w<i>` (e.g. ` tok`, token-sized)
//   stamp            append `[ts:<epoch ms>]` to every chunk, for per-chunk latency measurement
//   echoChunkChars   when echoing in a stream, the echo is split into pieces of this many chars
//
// GET /stats returns this worker's counters (bytes written, requests); with workers > 1 each
// worker has its own counters, so scenarios that read /stats run with one worker.
// The process prints `listening <port>` on stdout once every worker is ready.
import cluster from 'node:cluster';
import { createServer } from 'node:http';

const config = JSON.parse(process.argv[2] ?? '{}');
const workers = config.workers ?? 1;

if (cluster.isPrimary && workers > 1) {
  // The primary binds the port; workers share it (round-robin on macOS and Linux).
  let ready = 0;
  cluster.setupPrimary({ args: [JSON.stringify({ ...config, workers: 1, worker: true })] });
  for (let i = 0; i < workers; i++) cluster.fork();
  cluster.on('message', (_worker, message) => {
    if (message?.listening !== undefined) {
      ready += 1;
      if (ready === workers) process.stdout.write(`listening ${message.listening}\n`);
    }
  });
  const stop = () => {
    for (const worker of Object.values(cluster.workers ?? {})) worker?.kill('SIGKILL');
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} else {
  serve();
}

function serve() {
  const stats = { requests: 0, streams: 0, bytesWritten: 0, aborted: 0 };
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(stats));
      return;
    }
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":{"type":"not_found","message":"no such route"}}');
      return;
    }
    const parts = [];
    req.on('data', (part) => parts.push(part));
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"error":{"type":"invalid_request","message":"body is not JSON"}}');
        return;
      }
      const profile = config.profiles?.[body.model];
      if (!profile) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":{"type":"not_found","message":"unknown model"}}');
        return;
      }
      stats.requests += 1;
      if (body.stream) void stream(body, profile, res, stats);
      else void complete(body, profile, res);
    });
  });
  server.keepAliveTimeout = 65_000;
  server.listen(config.port ?? 0, '127.0.0.1', () => {
    const { port } = server.address();
    if (config.worker) process.send?.({ listening: port });
    else process.stdout.write(`listening ${port}\n`);
  });
  const stop = () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const countTokens = (text) => text.match(/[A-Za-z0-9]+|[^\sA-Za-z0-9]/g)?.length ?? 0;
const promptTokens = (messages) =>
  (messages ?? []).reduce((sum, m) => sum + countTokens(String(m.content ?? '')) + 1, 0);
const lastUser = (messages) =>
  [...(messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';

function filler(words) {
  const out = [];
  for (let i = 0; i < words; i++) out.push(`word${i % 100}`);
  return out.join(' ');
}

async function complete(body, profile, res) {
  if (profile.latencyMs) await sleep(profile.latencyMs);
  const echo = profile.echo ? `${lastUser(body.messages)} ` : '';
  const content = echo + filler(profile.completionWords ?? 64);
  const prompt = promptTokens(body.messages);
  const completion = countTokens(content);
  const payload = JSON.stringify({
    id: 'chatcmpl-fake',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: body.model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
    },
  });
  res.writeHead(200, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function chunkEvent(model, delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-fake',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

async function stream(body, profile, res, stats) {
  stats.streams += 1;
  let closed = false;
  res.on('close', () => {
    if (!res.writableFinished) {
      closed = true;
      stats.aborted += 1;
    }
  });
  const write = async (text) => {
    if (closed) return false;
    stats.bytesWritten += Buffer.byteLength(text);
    if (!res.write(text)) {
      // Respect TCP backpressure, as a real server does: wait until the reader drains.
      await new Promise((resolve) => {
        const done = () => {
          res.off('drain', done);
          res.off('close', done);
          resolve();
        };
        res.on('drain', done);
        res.on('close', done);
      });
    }
    return !closed;
  };

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.flushHeaders();
  if (profile.latencyMs) await sleep(profile.latencyMs);

  const pieces = [];
  if (profile.echo) {
    const text = lastUser(body.messages);
    const size = profile.echoChunkChars ?? 7;
    for (let i = 0; i < text.length; i += size) pieces.push(text.slice(i, i + size));
  }
  const chunks = profile.chunks ?? 50;
  const interval = profile.chunkIntervalMs ?? 20;
  const pad = profile.chunkChars ? 'x'.repeat(profile.chunkChars) : '';
  let content = '';
  let first = true;
  const emit = async (text) => {
    content += text;
    const delta = first ? { role: 'assistant', content: text } : { content: text };
    first = false;
    return write(chunkEvent(body.model, delta));
  };

  for (const piece of pieces) {
    if (!(await emit(piece))) return;
  }
  for (let i = 0; i < chunks; i++) {
    if (i > 0 && interval > 0) await sleep(interval);
    const stamp = profile.stamp
      ? `[ts:${(performance.timeOrigin + performance.now()).toFixed(3)}]`
      : '';
    const text = profile.chunkText ?? ` w${i}${pad}`;
    if (!(await emit(`${text}${stamp}`))) return;
  }
  const prompt = promptTokens(body.messages);
  const completion = countTokens(content);
  if (!(await write(chunkEvent(body.model, {}, 'stop')))) return;
  const usage = {
    id: 'chatcmpl-fake',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: body.model,
    choices: [],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
    },
  };
  if (!(await write(`data: ${JSON.stringify(usage)}\n\n`))) return;
  if (!(await write('data: [DONE]\n\n'))) return;
  res.end();
}
