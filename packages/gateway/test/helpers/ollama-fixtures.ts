import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import type { RecordedRequest } from './fake-upstream.js';

/** Bytes captured from a real Ollama server; see test/fixtures/ollama/README.md. */
export type OllamaFixture =
  | 'chat'
  | 'chat-stream'
  | 'tool-call'
  | 'tool-call-stream'
  | 'parallel-calls'
  | 'tool-choice-none'
  | 'tool-choice-named'
  | 'tool-choice-required'
  | 'model-not-found';

const dir = new URL('../fixtures/ollama/', import.meta.url);
const STREAMED: readonly OllamaFixture[] = ['chat-stream', 'tool-call-stream'];
const placeholderToken = /<[A-Z]+_\d+_([0-9a-f]+)>/;

export function ollamaRequest(name: OllamaFixture): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`${name}.request.json`, dir), 'utf8')) as Record<
    string,
    unknown
  >;
}

export function ollamaResponse(name: OllamaFixture): string {
  const ext = STREAMED.includes(name) ? 'sse' : 'json';
  return readFileSync(new URL(`${name}.response.${ext}`, dir), 'utf8');
}

/**
 * Replays a captured response byte for byte (SSE one event per write, as Ollama flushes them).
 * Masking placeholders carry a per-request token: the token of the capture is replaced by the
 * one in the request being answered, so the gateway can restore them.
 */
export function replayOllama(name: OllamaFixture, status = name === 'model-not-found' ? 404 : 200) {
  const recordedToken = placeholderToken.exec(JSON.stringify(ollamaRequest(name)))?.[1];
  return async (req: RecordedRequest, res: ServerResponse): Promise<void> => {
    let body = ollamaResponse(name);
    const token = placeholderToken.exec(JSON.stringify(req.body))?.[1];
    if (recordedToken && token) body = body.replaceAll(recordedToken, token);
    const streamed = STREAMED.includes(name);
    res.writeHead(status, {
      'content-type': streamed ? 'text/event-stream' : 'application/json',
    });
    if (!streamed) {
      res.end(body);
      return;
    }
    for (const event of body.split(/(?<=\n\n)/)) {
      await new Promise<void>((resolve) => {
        res.write(event, () => {
          resolve();
        });
      });
    }
    res.end();
  };
}
