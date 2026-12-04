// Rate limiter and quota: the latency cost of the Redis store against the in-memory store, and
// correctness with two gateway processes sharing one Redis.
import { gatewayConfig, overheadBody, PIPELINES, PROFILES } from '../lib/gateway-config.mjs';
import { runLoad } from '../lib/load.mjs';
import { freePort, scrape, startGateway, startRedis, startUpstream } from '../lib/processes.mjs';
import { log } from '../lib/report.mjs';
import { median, round } from '../lib/stats.mjs';

const REDIS_ENV = 'BENCH_REDIS_URL';

async function launch({ upstream, redis, tenants, name }) {
  const port = await freePort();
  const adminPort = await freePort();
  const limits = redis ? { store: 'redis', redis: { urlEnv: REDIS_ENV } } : { store: 'memory' };
  const { yaml, keys } = gatewayConfig({
    port,
    adminPort,
    upstreamUrl: upstream.url,
    tenants,
    limits,
  });
  const gateway = await startGateway({
    yaml,
    port,
    adminPort,
    name,
    env: redis ? { [REDIS_ENV]: redis.url } : {},
  });
  return { gateway, keys, yaml };
}

/** Same tenants and keys on two processes: the second gets the first one's config file. */
async function launchPair({ upstream, redis, tenants, name }) {
  const first = await launch({ upstream, redis, tenants, name: `${name}-a` });
  const port = await freePort();
  const adminPort = await freePort();
  const config = JSON.parse(first.yaml);
  config.server.port = port;
  config.server.adminPort = adminPort;
  const second = await startGateway({
    yaml: JSON.stringify(config),
    port,
    adminPort,
    name: `${name}-b`,
    env: redis ? { [REDIS_ENV]: redis.url } : {},
  });
  return { gateways: [first.gateway, second], keys: first.keys };
}

const chatUrl = (gateway) => `${gateway.url}/v1/chat/completions`;

export async function ratelimit({ quick = false } = {}) {
  const redis = await startRedis();
  if (!redis) {
    return { scenario: 'ratelimit', skipped: 'redis-server not found', correct: true };
  }
  const upstream = await startUpstream({ workers: 3, profiles: PROFILES });
  try {
    const latency = quick ? undefined : await latencyCost({ upstream, redis });
    const rateLimit = {
      redis: await sharedBucket({ upstream, redis, quick }),
      memory: quick ? undefined : await sharedBucket({ upstream, redis: undefined, quick }),
    };
    const quota = await sharedQuota({ upstream, redis, quick });
    return {
      scenario: 'ratelimit',
      redisVersion: redis.version,
      latency,
      rateLimit,
      quota,
      correct: rateLimit.redis.withinBudget && quota.withinBound,
    };
  } finally {
    await upstream.stop();
    await redis.stop();
  }
}

/** p50/p95/p99 with the in-memory store and with Redis, interleaved, at two concurrencies. */
async function latencyCost({ upstream, redis }) {
  const tenants = { off: { pipeline: PIPELINES.off } };
  const memory = await launch({ upstream, tenants, name: 'rl-memory' });
  const remote = await launch({ upstream, redis, tenants, name: 'rl-redis' });
  const runs = [];
  let storeErrors;
  try {
    for (const concurrency of [1, 32]) {
      for (let repeat = 0; repeat < 3; repeat++) {
        for (const [store, { gateway, keys }] of Object.entries({ memory, redis: remote })) {
          const result = await runLoad({
            url: chatUrl(gateway),
            headers: { authorization: `Bearer ${keys.off}` },
            body: overheadBody('fast'),
            concurrency,
            durationMs: 8_000,
            warmupMs: 2_000,
          });
          memory.gateway.assertAlive();
          remote.gateway.assertAlive();
          runs.push({ store, repeat, ...result });
          log(
            `  ratelimit latency c=${concurrency} ${store.padEnd(6)} rps=${result.rps}`,
            `p50=${result.latencyMs.p50} p95=${result.latencyMs.p95} p99=${result.latencyMs.p99}`,
            `statuses=${JSON.stringify(result.statuses)}`,
          );
        }
      }
    }
    storeErrors = sumMatching(
      await scrape(remote.gateway.adminUrl),
      'gateway_limits_store_errors_total',
    );
  } finally {
    await memory.gateway.stop();
    await remote.gateway.stop();
  }
  const rows = [1, 32].map((concurrency) => {
    const row = { concurrency };
    for (const store of ['memory', 'redis']) {
      const mine = runs.filter((r) => r.concurrency === concurrency && r.store === store);
      row[store] = {
        rps: median(mine.map((r) => r.rps)),
        p50: median(mine.map((r) => r.latencyMs.p50)),
        p95: median(mine.map((r) => r.latencyMs.p95)),
        p99: median(mine.map((r) => r.latencyMs.p99)),
        p50Range: [
          Math.min(...mine.map((r) => r.latencyMs.p50)),
          Math.max(...mine.map((r) => r.latencyMs.p50)),
        ],
      };
    }
    row.addedByRedisMs = {
      p50: round(row.redis.p50 - row.memory.p50),
      p95: round(row.redis.p95 - row.memory.p95),
      p99: round(row.redis.p99 - row.memory.p99),
    };
    return row;
  });
  return { rows, redisStoreErrors: storeErrors, runs };
}

function sumMatching(metrics, prefix) {
  return Object.entries(metrics)
    .filter(([k]) => k.startsWith(prefix))
    .reduce((sum, [, v]) => sum + v, 0);
}

/**
 * Two gateways, one tenant with a budget of `requestsPerMinute`, hammered through both at once.
 * The bucket starts full and refills continuously, so over a span of `s` seconds at most
 * `rpm + rpm * s / 60` requests may be admitted in total. The span is measured on the client from
 * the first send to the last response, which contains the span Redis saw.
 */
async function sharedBucket({ upstream, redis, quick }) {
  const requestsPerMinute = 120;
  const durationMs = quick ? 3_000 : 6_000;
  const tenants = { rl: { pipeline: PIPELINES.off, requestsPerMinute } };
  const { gateways, keys } = await launchPair({
    upstream,
    redis,
    tenants,
    name: redis ? 'bucket-redis' : 'bucket-memory',
  });
  let results;
  const started = performance.now();
  try {
    results = await Promise.all(
      gateways.map((gateway) =>
        runLoad({
          url: chatUrl(gateway),
          headers: { authorization: `Bearer ${keys.rl}` },
          body: overheadBody('fast'),
          concurrency: 16,
          durationMs,
        }),
      ),
    );
    for (const g of gateways) g.assertAlive();
  } finally {
    await Promise.all(gateways.map((g) => g.stop()));
  }
  const spanSeconds = (performance.now() - started) / 1000;
  const admitted = results.map((r) => r.statuses['200'] ?? 0);
  const rejected = results.map((r) => r.statuses['429'] ?? 0);
  const other = results.map(
    (r) =>
      Object.entries(r.statuses)
        .filter(([s]) => s !== '200' && s !== '429')
        .reduce((a, [, v]) => a + v, 0) + Object.values(r.errors).reduce((a, v) => a + v, 0),
  );
  const totalAdmitted = admitted[0] + admitted[1];
  const budget = Math.floor(requestsPerMinute + (requestsPerMinute * spanSeconds) / 60);
  const result = {
    store: redis ? 'redis' : 'memory',
    processes: 2,
    requestsPerMinute,
    spanSeconds: round(spanSeconds, 2),
    budget,
    admittedPerProcess: admitted,
    rejectedPerProcess: rejected,
    otherPerProcess: other,
    totalAdmitted,
    withinBudget: totalAdmitted <= budget && other.every((o) => o === 0),
  };
  log(
    `  ratelimit bucket store=${result.store} admitted=${admitted.join('+')}=${totalAdmitted}`,
    `rejected=${rejected.join('+')} budget=${budget} (span ${result.spanSeconds} s)`,
  );
  return result;
}

/**
 * Two gateways, one tenant with a daily token quota, every request carrying `max_tokens` so the
 * reservation is an upper bound of its usage. After the run, the Redis counter must not exceed
 * the quota by more than one request's actual usage.
 */
async function sharedQuota({ upstream, redis, quick }) {
  const tokensPerDay = 50_000;
  const tenants = { q: { pipeline: PIPELINES.off, tokensPerDay } };
  const { gateways, keys } = await launchPair({ upstream, redis, tenants, name: 'quota-redis' });
  const body = overheadBody('fast');
  // One request alone, to learn its exact usage and reservation size.
  const probe = await fetch(chatUrl(gateways[0]), {
    method: 'POST',
    headers: { authorization: `Bearer ${keys.q}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const usage = (await probe.json()).usage;
  let results;
  try {
    results = await Promise.all(
      gateways.map((gateway) =>
        runLoad({
          url: chatUrl(gateway),
          headers: { authorization: `Bearer ${keys.q}` },
          body,
          concurrency: 32,
          durationMs: quick ? 2_000 : 4_000,
        }),
      ),
    );
    for (const g of gateways) g.assertAlive();
  } finally {
    await Promise.all(gateways.map((g) => g.stop()));
  }
  const day = new Date().toISOString().slice(0, 10);
  const counter = Number(redis.cli('GET', `genai-gateway:quota:q:${day}`));
  const admitted = 1 + results.reduce((a, r) => a + (r.statuses['200'] ?? 0), 0);
  const rejected = results.reduce((a, r) => a + (r.statuses['429'] ?? 0), 0);
  const expectedCounter = admitted * usage.total_tokens;
  const overshoot = counter - tokensPerDay;
  const result = {
    processes: 2,
    tokensPerDay,
    requestUsageTokens: usage.total_tokens,
    reservationTokens: 'prompt estimate + max_tokens (256)',
    admitted,
    rejected,
    redisCounter: counter,
    counterEqualsSumOfUsage: counter === expectedCounter,
    overshootTokens: overshoot,
    bound: usage.total_tokens,
    withinBound: overshoot < usage.total_tokens && counter === expectedCounter,
  };
  log(
    `  quota admitted=${admitted} rejected=${rejected} counter=${counter}`,
    `limit=${tokensPerDay} overshoot=${overshoot} (one request = ${usage.total_tokens})`,
  );
  return result;
}
