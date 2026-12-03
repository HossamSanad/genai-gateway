import type { Clock } from '../domain/index.js';

export interface QuotaStatus {
  allowed: boolean;
  limit: number;
  used: number;
  remaining: number;
  /** Epoch milliseconds at which the current period ends (next UTC midnight). */
  resetAt: number;
}

/** Asynchronous so a shared (e.g. Redis-backed) implementation can replace the in-memory one. */
export interface QuotaStore {
  /** Pre-check: is any of today's budget left? Does not reserve tokens. */
  check(tenantId: string, tokensPerDay: number): Promise<QuotaStatus>;
  /** Records actual usage after a call completes. */
  charge(tenantId: string, tokens: number): Promise<void>;
}

const DAY_MS = 86_400_000;

/** Index of the UTC day containing `epochMs`. */
function utcDay(epochMs: number): number {
  return Math.floor(epochMs / DAY_MS);
}

/**
 * Per-tenant token counter for the current UTC day. A request is admitted while usage is below
 * the limit; since usage is only known afterwards, the last admitted request may overshoot.
 */
export class InMemoryQuotaStore implements QuotaStore {
  private readonly usage = new Map<string, { day: number; used: number }>();

  constructor(private readonly clock: Clock) {}

  check(tenantId: string, tokensPerDay: number): Promise<QuotaStatus> {
    const day = utcDay(this.clock.now());
    const used = this.usedOn(tenantId, day);
    return Promise.resolve({
      allowed: used < tokensPerDay,
      limit: tokensPerDay,
      used,
      remaining: Math.max(0, tokensPerDay - used),
      resetAt: (day + 1) * DAY_MS,
    });
  }

  charge(tenantId: string, tokens: number): Promise<void> {
    if (tokens > 0) {
      const day = utcDay(this.clock.now());
      this.usage.set(tenantId, { day, used: this.usedOn(tenantId, day) + tokens });
    }
    return Promise.resolve();
  }

  private usedOn(tenantId: string, day: number): number {
    const entry = this.usage.get(tenantId);
    return entry?.day === day ? entry.used : 0;
  }
}
