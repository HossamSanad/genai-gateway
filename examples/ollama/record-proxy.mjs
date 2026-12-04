// A recording proxy for looking at what the provider receives. Point the gateway's Ollama
// provider at it (OLLAMA_BASE_URL=http://127.0.0.1:11435/v1); it forwards every request to
// Ollama unchanged, streams the response back, and appends one JSON line per exchange to
// RECORD_FILE (default ollama-traffic.jsonl): the request body as sent and the response body as
// received. Local debugging only: the file holds whatever the gateway sent, so with masking off
// it holds the prompts in clear.
//
//   node examples/ollama/record-proxy.mjs
//   UPSTREAM=http://127.0.0.1:11434 PORT=11435 RECORD_FILE=traffic.jsonl node examples/ollama/record-proxy.mjs
import { appendFileSync } from 'node:fs';
import { createServer, request } from 'node:http';

const upstream = new URL(process.env.UPSTREAM ?? 'http://127.0.0.1:11434');
const port = Number(process.env.PORT ?? 11435);
const file = process.env.RECORD_FILE ?? 'ollama-traffic.jsonl';
let sequence = 0;

function record(entry) {
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

createServer((req, res) => {
  const id = (sequence += 1);
  const body = [];
  req.on('data', (chunk) => body.push(chunk));
  req.on('end', () => {
    const sent = Buffer.concat(body);
    const started = Date.now();
    const forward = request(
      {
        host: upstream.hostname,
        port: upstream.port,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: upstream.host },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        const received = [];
        upstreamRes.on('data', (chunk) => {
          received.push(chunk);
          res.write(chunk);
        });
        upstreamRes.on('end', () => {
          res.end();
          record({
            id,
            path: req.url,
            status: upstreamRes.statusCode,
            ms: Date.now() - started,
            request: sent.toString('utf8'),
            response: Buffer.concat(received).toString('utf8'),
          });
        });
        upstreamRes.on('error', () => res.destroy());
      },
    );
    forward.on('error', (error) => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
      record({ id, path: req.url, error: error.message, request: sent.toString('utf8') });
    });
    // The gateway gave up (client disconnect, timeout): cancel the upstream request too.
    res.on('close', () => {
      if (res.writableFinished) return;
      forward.destroy();
      record({ id, path: req.url, ms: Date.now() - started, clientClosed: true });
    });
    forward.end(sent);
  });
}).listen(port, '127.0.0.1', () => {
  console.log(`recording proxy on http://127.0.0.1:${port} -> ${upstream.origin}, writing ${file}`);
});
