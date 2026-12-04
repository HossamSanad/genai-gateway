// Backpressure: slow SSE readers in front of an upstream that streams as fast as the socket
// accepts. If the gateway buffered what the client has not read yet, its memory would grow with
// the upstream's output; with backpressure, the upstream is held back instead. Both are measured:
// gateway RSS and heap, and the gap between bytes the upstream wrote and bytes clients read.
import { connect } from 'node:net';
import { gatewayConfig, PIPELINES, PROFILES } from '../lib/gateway-config.mjs';
import { freePort, rssOf, scrape, sleep, startGateway, startUpstream } from '../lib/processes.mjs';
import { log } from '../lib/report.mjs';
import { mib, round } from '../lib/stats.mjs';

/**
 * A client that reads at most one socket buffer (up to 16 KiB) every `intervalMs`: the socket
 * stays paused in between, so TCP flow control pushes back on the sender.
 */
function slowReader({ port, key, intervalMs }) {
  const body = JSON.stringify({
    model: 'flood',
    stream: true,
    messages: [{ role: 'user', content: 'go' }],
  });
  const socket = connect(port, '127.0.0.1');
  const state = { bytes: 0, closed: false, error: undefined };
  socket.on('connect', () => {
    socket.write(
      `POST /v1/chat/completions HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${key}\r\n` +
        `content-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n` +
        `connection: close\r\n\r\n${body}`,
    );
    socket.pause();
  });
  socket.on('error', (e) => (state.error = e.code ?? e.message));
  socket.on('close', () => (state.closed = true));
  const timer = setInterval(() => {
    const chunk = socket.read();
    if (chunk) state.bytes += chunk.length;
  }, intervalMs);
  return {
    state,
    destroy() {
      clearInterval(timer);
      socket.destroy();
    },
  };
}

/** A client that reads as fast as it can, to show what the path can carry. */
function fastReader({ port, key }) {
  const body = JSON.stringify({
    model: 'flood',
    stream: true,
    messages: [{ role: 'user', content: 'go' }],
  });
  return new Promise((resolve) => {
    const started = performance.now();
    let bytes = 0;
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `POST /v1/chat/completions HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${key}\r\n` +
          `content-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n` +
          `connection: close\r\n\r\n${body}`,
      );
    });
    let tail = '';
    socket.on('data', (d) => {
      bytes += d.length;
      tail = (tail + d.toString('latin1')).slice(-64);
    });
    socket.on('close', () => {
      const seconds = (performance.now() - started) / 1000;
      resolve({
        bytes,
        seconds: round(seconds, 2),
        mibPerSecond: round(bytes / 2 ** 20 / seconds, 1),
        endedWithDone: tail.includes('[DONE]'),
      });
    });
  });
}

export async function backpressure({ quick = false } = {}) {
  const readers = quick ? 5 : 20;
  const durationMs = quick ? 10_000 : 60_000;
  const intervalMs = 100;

  const upstream = await startUpstream({ workers: 1, profiles: PROFILES });
  const port = await freePort();
  const adminPort = await freePort();
  const { yaml, keys } = gatewayConfig({
    port,
    adminPort,
    upstreamUrl: upstream.url,
    tenants: { full: { pipeline: PIPELINES.full } },
  });
  const gateway = await startGateway({ yaml, port, adminPort, name: 'backpressure' });

  try {
    const baseline = await sample();
    const clients = Array.from({ length: readers }, () =>
      slowReader({ port, key: keys.full, intervalMs }),
    );
    const samples = [];
    const t0 = performance.now();
    while (performance.now() - t0 < durationMs) {
      await sleep(quick ? 1_000 : 2_000);
      samples.push({
        tSeconds: round((performance.now() - t0) / 1000, 1),
        ...(await sample(clients)),
      });
    }
    gateway.assertAlive();
    for (const c of clients) c.destroy();
    await sleep(1_500);
    const afterDisconnect = await sample();
    const upstreamStats = await upstream.stats();

    let fast;
    if (!quick) fast = await fastReader({ port, key: keys.full });

    const last = samples.at(-1);
    const mid = samples[Math.floor(samples.length / 2)];
    const result = {
      scenario: 'backpressure',
      parameters: {
        readers,
        durationMs,
        readerPace: `at most one 16 KiB socket read every ${intervalMs} ms`,
        upstreamProfile: PROFILES.flood,
        upstreamStreamBytesApprox: PROFILES.flood.chunks * (PROFILES.flood.chunkChars + 150),
        pipeline: 'masking + content filter',
      },
      baseline,
      samples,
      afterDisconnect,
      upstreamStats,
      fastReader: fast,
      summary: {
        clientReadMiB: mib(last.clientReadBytes),
        upstreamWrittenMiB: mib(last.upstreamWrittenBytes),
        gapMiB: { mid: mib(mid.gapBytes), end: mib(last.gapBytes) },
        gatewayRssMiB: {
          baseline: mib(baseline.gatewayRssBytes),
          max: mib(Math.max(...samples.map((s) => s.gatewayRssBytes))),
          afterDisconnect: mib(afterDisconnect.gatewayRssBytes),
        },
        gatewayHeapUsedMiB: {
          baseline: mib(baseline.heapUsedBytes),
          max: mib(Math.max(...samples.map((s) => s.heapUsedBytes))),
        },
        activeStreamsAfterDisconnect: afterDisconnect.activeStreams,
        upstreamStreamsAborted: upstreamStats.aborted,
      },
    };
    const s = result.summary;
    // Backpressure holds when what the upstream has written but clients have not read stays
    // bounded (a few socket buffers per stream) instead of growing with time. The growth check is
    // the property; the absolute cap only catches a runaway. It allows for the four kernel buffers
    // a stream crosses (upstream send, gateway receive, gateway send, client receive), which Linux
    // autotunes to several MiB each, far more than macOS does.
    result.backpressureHolds = s.gapMiB.end < 24 * readers && s.gapMiB.end < s.gapMiB.mid * 1.5 + 1;
    result.disconnectCleansUp =
      s.activeStreamsAfterDisconnect === 0 && s.upstreamStreamsAborted === readers;
    // The heap must not grow with the bytes streamed: what a stream holds is bounded by socket
    // buffers and the pipeline's windows, not by its length (src/repro/stream-retains-content.mjs
    // reproduces the adapters' former habit of keeping the whole completion).
    s.gatewayHeapGrowthPerMiBDelivered = round(
      (s.gatewayHeapUsedMiB.max - s.gatewayHeapUsedMiB.baseline) / s.clientReadMiB,
      2,
    );
    result.memoryBoundedIndependentOfStreamLength = s.gatewayHeapGrowthPerMiBDelivered < 0.25;
    // Asserted on the full run only: the quick run delivers too few bytes for the heap's garbage
    // collection saw-tooth to be distinguishable from growth (the CI profile runs the precise
    // reproduction script instead).
    result.correct =
      result.backpressureHolds &&
      result.disconnectCleansUp &&
      (quick || result.memoryBoundedIndependentOfStreamLength);
    log(
      `  backpressure readers=${readers}: clients read ${s.clientReadMiB} MiB, upstream wrote`,
      `${s.upstreamWrittenMiB} MiB (gap mid ${s.gapMiB.mid} / end ${s.gapMiB.end} MiB);`,
      `gateway rss ${s.gatewayRssMiB.baseline} -> max ${s.gatewayRssMiB.max} MiB;`,
      `upstream aborted ${s.upstreamStreamsAborted}; fast reader ${JSON.stringify(fast)}`,
    );
    return result;
  } finally {
    await gateway.stop();
    await upstream.stop();
  }

  async function sample(clients = []) {
    const metrics = await scrape(gateway.adminUrl);
    const stats = await upstream.stats();
    const clientReadBytes = clients.reduce((a, c) => a + c.state.bytes, 0);
    return {
      gatewayRssBytes: rssOf(gateway.pid),
      heapUsedBytes: metrics.gateway_nodejs_heap_size_used_bytes,
      externalBytes: metrics.gateway_nodejs_external_memory_bytes,
      activeStreams: metrics.gateway_chat_active_streams,
      upstreamWrittenBytes: stats.bytesWritten,
      clientReadBytes,
      gapBytes: stats.bytesWritten - clientReadBytes,
      clientErrors: clients.filter((c) => c.state.error).length,
    };
  }
}
