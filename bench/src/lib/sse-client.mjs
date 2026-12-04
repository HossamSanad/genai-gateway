// An SSE-aware client for OpenAI-style chat streams. Measures time to headers, time to first
// content, per-chunk delivery latency (from `[ts:...]` stamps written by the fake upstream), and
// how the stream ended: `[DONE]`, an error event, or a broken connection.
import { request } from 'node:http';

const STAMP = /\[ts:(\d+\.\d+)\]/g;
const now = () => performance.timeOrigin + performance.now();

/**
 * Opens one stream and resolves when it ends, however it ends. Never rejects.
 * `agent` may be shared for keep-alive; `onEvent(event)` sees every parsed data payload.
 */
export function openStream({ url, headers = {}, body, agent, signal }) {
  const target = new URL(url);
  const payload = Buffer.from(JSON.stringify(body));
  const result = {
    start: now(),
    status: undefined,
    headersAt: undefined,
    firstContentAt: undefined,
    endAt: undefined,
    done: false,
    errorEvent: undefined,
    finishReason: undefined,
    usage: undefined,
    content: '',
    chunkLagsMs: [],
    events: 0,
    transportError: undefined,
    requestId: undefined,
  };
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      result.endAt = now();
      resolve(result);
    };
    const req = request(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        agent,
        signal,
        headers: {
          ...headers,
          'content-type': 'application/json',
          'content-length': payload.length,
          accept: 'text/event-stream',
        },
      },
      (res) => {
        result.status = res.statusCode;
        result.headersAt = now();
        result.requestId = res.headers['x-request-id'];
        res.setEncoding('utf8');
        let buffer = '';
        let scanFrom = 0;
        res.on('data', (text) => {
          const arrived = now();
          buffer += text;
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            for (const line of block.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const data = line.slice(5).trim();
              result.events += 1;
              if (data === '[DONE]') {
                result.done = true;
                continue;
              }
              let json;
              try {
                json = JSON.parse(data);
              } catch {
                continue;
              }
              if (json.error) {
                result.errorEvent = json.error.code ?? 'unknown';
                continue;
              }
              if (json.usage) result.usage = json.usage;
              const choice = json.choices?.[0];
              if (choice?.finish_reason) result.finishReason = choice.finish_reason;
              const delta = choice?.delta?.content;
              if (delta) {
                if (result.firstContentAt === undefined) result.firstContentAt = arrived;
                result.content += delta;
                // Stamps may be split across events (the content filter re-chunks text), so
                // scan the accumulated content for stamps completed by this delta.
                STAMP.lastIndex = scanFrom;
                let match;
                while ((match = STAMP.exec(result.content)) !== null) {
                  result.chunkLagsMs.push(arrived - Number(match[1]));
                  scanFrom = STAMP.lastIndex;
                }
              }
            }
          }
        });
        res.on('end', finish);
        res.on('error', (error) => {
          result.transportError = error.code ?? error.message;
          finish();
        });
        res.on('close', () => {
          if (!res.complete && !result.transportError) result.transportError = 'incomplete';
          finish();
        });
      },
    );
    req.on('error', (error) => {
      result.transportError = error.code ?? error.message;
      finish();
    });
    req.end(payload);
  });
}

/** Seconds-level summary helpers for a list of stream results. */
export function classifyStreams(results) {
  const counts = { total: results.length, done: 0, errorEvent: 0, transportError: 0, other: 0 };
  const byError = {};
  for (const r of results) {
    if (r.transportError) {
      counts.transportError += 1;
      byError[r.transportError] = (byError[r.transportError] ?? 0) + 1;
    } else if (r.errorEvent) {
      counts.errorEvent += 1;
      byError[`event:${r.errorEvent}`] = (byError[`event:${r.errorEvent}`] ?? 0) + 1;
    } else if (r.done) counts.done += 1;
    else counts.other += 1;
  }
  return { ...counts, byError };
}
