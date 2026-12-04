// Reproduction: the gateway's memory per open stream must not grow with the length of the
// output, only with what is buffered for a slow client. Exits 1 if it does.
//
// The defect: `OpenAiCompatibleProvider.chatStream` (and the Anthropic adapter) appended every
// delta to a local `content` string, used only to estimate usage when the upstream sends none, so
// each open stream kept its entire completion in memory. The adapters now count tokens
// incrementally (`TokenCounter`) instead. This script consumes one long stream from the fake
// upstream twice, measuring the heap after a forced collection every 10 MiB:
//
//   1. through the adapter (`chatStream`), as the gateway does;
//   2. through the same SSE reader the adapter uses (`readSse`) without the adapter, as control.
//
// With the defect the live heap grew by roughly the bytes consumed; the control stays flat.
//
//   node --expose-gc src/repro/stream-retains-content.mjs     (needs `npm run build` at the root)
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_DIR, startUpstream } from '../lib/processes.mjs';

if (typeof globalThis.gc !== 'function') {
  process.stderr.write('run with: node --expose-gc src/repro/stream-retains-content.mjs\n');
  process.exit(2);
}
const dist = (path) => pathToFileURL(join(REPO_DIR, 'packages/gateway/dist', path)).href;
const { OpenAiCompatibleProvider } = await import(dist('providers/openai-compatible.js'));
const { readSse } = await import(dist('providers/http.js'));

const MiB = 2 ** 20;
const liveHeapMiB = () => {
  globalThis.gc();
  return Math.round(process.memoryUsage().heapUsed / MiB);
};

// 12 500 chunks of 8 KiB of content: about 100 MiB of completion text.
const upstream = await startUpstream({
  workers: 1,
  profiles: { long: { latencyMs: 0, chunks: 12_500, chunkIntervalMs: 0, chunkChars: 8192 } },
});
const clock = {
  now: () => Date.now(),
  setTimeout: (f, ms) => clearTimeout.bind(null, setTimeout(f, ms)),
};
const request = { model: 'long', messages: [{ role: 'user', content: 'go' }] };

async function viaAdapter() {
  const provider = new OpenAiCompatibleProvider(
    { id: 'fake', type: 'openai-compatible', baseUrl: `${upstream.url}/v1` },
    undefined,
    { fetch: globalThis.fetch, clock },
  );
  const series = [];
  let bytes = 0;
  let next = 0;
  const signal = new AbortController().signal;
  for await (const chunk of provider.chatStream(request, { signal, requestId: 'repro' })) {
    if (chunk.type !== 'delta') continue;
    bytes += chunk.content.length;
    if (bytes >= next) {
      series.push({ consumedMiB: Math.round(bytes / MiB), liveHeapMiB: liveHeapMiB() });
      next += 10 * MiB;
    }
  }
  return series;
}

async function viaSseReaderOnly() {
  const response = await fetch(`${upstream.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...request, stream: true }),
  });
  const series = [];
  let bytes = 0;
  let next = 0;
  for await (const event of readSse(response, new AbortController().signal, 'control')) {
    if (event.data.trim() === '[DONE]') break;
    const delta = JSON.parse(event.data).choices?.[0]?.delta?.content;
    if (!delta) continue;
    bytes += delta.length;
    if (bytes >= next) {
      series.push({ consumedMiB: Math.round(bytes / MiB), liveHeapMiB: liveHeapMiB() });
      next += 10 * MiB;
    }
  }
  return series;
}

const baseline = liveHeapMiB();
const adapter = await viaAdapter();
const afterAdapter = liveHeapMiB();
const control = await viaSseReaderOnly();
await upstream.stop();

const growth = (series) => series.at(-1).liveHeapMiB - series[0].liveHeapMiB;
const result = {
  baselineLiveHeapMiB: baseline,
  adapter: { series: adapter, growthMiB: growth(adapter) },
  liveHeapAfterAdapterStreamEndedMiB: afterAdapter,
  control: { series: control, growthMiB: growth(control) },
};
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
const reproduced = growth(adapter) > 50 && growth(control) < 10;
process.stdout.write(
  reproduced
    ? `REPRODUCED: live heap grew ${growth(adapter)} MiB through the adapter, ${growth(control)} MiB without it.\n`
    : 'not reproduced\n',
);
process.exit(reproduced ? 1 : 0);
