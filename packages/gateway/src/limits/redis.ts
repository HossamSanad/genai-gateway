import { createHash } from 'node:crypto';
import { Redis } from 'ioredis';
import type { RedisLimitsConfig } from '../config/index.js';
import type { Clock } from '../domain/index.js';
import {
  DAY_MS,
  quotaStatus,
  utcDay,
  type QuotaAdmission,
  type QuotaReservation,
  type QuotaStatus,
  type QuotaStore,
} from './quota.js';
import type { RateLimitDecision, RateLimiter } from './rate-limiter.js';

/**
 * A Lua script run with EVALSHA, falling back to EVAL (which also caches it) when the server
 * answers NOSCRIPT: after a restart, a failover to a replica, or SCRIPT FLUSH.
 */
export class LuaScript {
  readonly sha: string;

  constructor(readonly source: string) {
    this.sha = createHash('sha1').update(source, 'utf8').digest('hex');
  }

  async run(
    redis: Redis,
    keys: readonly string[],
    args: readonly (string | number)[],
  ): Promise<unknown> {
    try {
      return await redis.evalsha(this.sha, keys.length, ...keys, ...args);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('NOSCRIPT')) throw error;
      return redis.eval(this.source, keys.length, ...keys, ...args);
    }
  }
}

/*
 * Time comes from the server's TIME so replicas with skewed clocks share one notion of "now".
 * Calling a non-deterministic command before writing is safe because Redis replicates scripts by
 * their effects (the HSET/PEXPIRE below, with computed values), not by re-running them: the
 * default since Redis 5 and the only mode since Redis 7, so `redis.replicate_commands()` is
 * neither needed nor called.
 *
 * The bucket key expires when the bucket would be full again, which is indistinguishable from a
 * missing key, so idle tenants cost no memory.
 */
const TOKEN_BUCKET = new LuaScript(`
local capacity = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local rate = capacity / window_ms
local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])
if tokens == nil or ts == nil then
  tokens = capacity
  ts = now
end
tokens = math.min(capacity, tokens + math.max(0, now - ts) * rate)
local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end
local reset_ms = math.ceil((capacity - tokens) / rate)
local retry_ms = 0
if allowed == 0 then
  retry_ms = math.ceil((1 - tokens) / rate)
end
redis.call('HSET', KEYS[1], 'tokens', string.format('%.17g', tokens), 'ts', string.format('%d', now))
redis.call('PEXPIRE', KEYS[1], math.max(1, reset_ms))
return { allowed, math.floor(tokens), reset_ms, retry_ms }
`);

/** Admission and reservation in one step, so no two requests can both see the same headroom. */
const QUOTA_RESERVE = new LuaScript(`
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
if used >= tonumber(ARGV[1]) then
  return { 0, used }
end
used = redis.call('INCRBY', KEYS[1], ARGV[2])
redis.call('PEXPIREAT', KEYS[1], ARGV[3])
return { 1, used }
`);

const QUOTA_ADJUST = new LuaScript(`
local used = redis.call('INCRBY', KEYS[1], ARGV[1])
redis.call('PEXPIREAT', KEYS[1], ARGV[2])
return used
`);

/** The scripts, exported for operational checks (e.g. `SCRIPT EXISTS <sha>`). */
export const LIMIT_SCRIPTS = {
  tokenBucket: TOKEN_BUCKET,
  quotaReserve: QUOTA_RESERVE,
  quotaAdjust: QUOTA_ADJUST,
} as const;

const WINDOW_MS = 60_000;

function toNumbers(reply: unknown, length: number): number[] {
  if (!Array.isArray(reply) || reply.length !== length) {
    throw new Error('unexpected reply from limit script');
  }
  return reply.map((value) => Number(value));
}

/** Token bucket per key in Redis; same semantics as `InMemoryRateLimiter`, shared by replicas. */
export class RedisRateLimiter implements RateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix: string,
  ) {}

  key(bucket: string): string {
    return `${this.keyPrefix}ratelimit:${bucket}`;
  }

  async consume(key: string, requestsPerMinute: number): Promise<RateLimitDecision> {
    const reply = await TOKEN_BUCKET.run(
      this.redis,
      [this.key(key)],
      [requestsPerMinute, WINDOW_MS],
    );
    const [allowed, remaining, resetMs, retryAfterMs] = toNumbers(reply, 4) as [
      number,
      number,
      number,
      number,
    ];
    return {
      allowed: allowed === 1,
      limit: requestsPerMinute,
      remaining,
      resetMs,
      retryAfterMs,
    };
  }
}

/**
 * Daily token counters in Redis, one key per tenant and UTC day. The day is taken from the
 * gateway's clock, so replicas whose clocks disagree by `s` seconds may count up to `s` seconds of
 * traffic around midnight against different days.
 */
export class RedisQuotaStore implements QuotaStore {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix: string,
    private readonly clock: Clock,
  ) {}

  key(tenantId: string, day: number): string {
    const date = new Date(day * DAY_MS).toISOString().slice(0, 10);
    return `${this.keyPrefix}quota:${tenantId}:${date}`;
  }

  async check(tenantId: string, tokensPerDay: number): Promise<QuotaStatus> {
    const day = utcDay(this.clock.now());
    const used = Number((await this.redis.get(this.key(tenantId, day))) ?? 0);
    return quotaStatus(used, tokensPerDay, day);
  }

  async reserve(
    tenantId: string,
    tokensPerDay: number,
    estimatedTokens: number,
  ): Promise<QuotaAdmission> {
    const day = utcDay(this.clock.now());
    const tokens = Math.max(0, Math.ceil(estimatedTokens));
    const reply = await QUOTA_RESERVE.run(
      this.redis,
      [this.key(tenantId, day)],
      [tokensPerDay, tokens, expiresAt(day)],
    );
    const [admitted, used] = toNumbers(reply, 2) as [number, number];
    const status = quotaStatus(used, tokensPerDay, day);
    if (admitted !== 1) return { ...status, allowed: false };
    return { ...status, allowed: true, reservation: { tenantId, day, tokens } };
  }

  async settle(reservation: QuotaReservation, actualTokens: number): Promise<void> {
    const delta = Math.max(0, Math.ceil(actualTokens)) - reservation.tokens;
    if (delta === 0) return;
    await QUOTA_ADJUST.run(
      this.redis,
      [this.key(reservation.tenantId, reservation.day)],
      [delta, expiresAt(reservation.day)],
    );
  }
}

/** A day's counter outlives the day by one more, so requests that span midnight still settle. */
function expiresAt(day: number): number {
  return (day + 2) * DAY_MS;
}

export interface RedisConnectionEvents {
  /** Connection-level failures (refused, reset, DNS...). Command failures surface separately. */
  onError(error: Error): void;
}

/**
 * The one Redis connection used by the limiters. Commands fail fast instead of queueing while
 * disconnected, and each has a short timeout, so a sick Redis costs a request at most
 * `commandTimeoutMs` before the failure policy applies.
 */
export class RedisLimitsConnection {
  readonly redis: Redis;
  private reachable = false;

  constructor(url: string, config: RedisLimitsConfig, events: RedisConnectionEvents) {
    this.redis = new Redis(url, {
      lazyConnect: true,
      connectTimeout: config.connectTimeoutMs,
      commandTimeout: config.commandTimeoutMs,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: (attempt) => Math.min(attempt * 200, 2_000),
      connectionName: 'genai-gateway-limits',
    });
    this.redis.on('ready', () => {
      this.reachable = true;
    });
    this.redis.on('error', (error: Error) => {
      events.onError(error);
    });
  }

  /** Whether Redis has been reachable at least once since start. */
  get everReachable(): boolean {
    return this.reachable;
  }

  get connected(): boolean {
    return this.redis.status === 'ready';
  }

  /**
   * Starts connecting. A first failure is not fatal: the client keeps reconnecting in the
   * background and the failure policy covers requests in the meantime.
   */
  async connect(): Promise<boolean> {
    try {
      await this.redis.connect();
      return true;
    } catch {
      return false;
    }
  }

  /** Closes the connection: QUIT if connected (bounded by the command timeout), else at once. */
  async close(): Promise<void> {
    if (this.redis.status === 'end') return;
    if (this.redis.status === 'ready') {
      try {
        // QUIT resolves on the server's reply; the socket closes (status `end`) a tick later.
        const ended = new Promise<void>((resolve) => this.redis.once('end', resolve));
        await this.redis.quit();
        await ended;
        return;
      } catch {
        // Fall through to a hard disconnect.
      }
    }
    this.redis.disconnect(false);
  }
}
