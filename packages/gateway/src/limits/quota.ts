import type { Clock } from '../domain/index.js';

export interface QuotaStatus {
  allowed: boolean;
  limit: number;
  /** Tokens counted today, including reservations of requests still in flight. */
  used: number;
  remaining: number;
  /** Epoch milliseconds at which the current period ends (next UTC midnight). */
  resetAt: number;
}

/** Tokens provisionally charged when a request is admitted; settled once it ends. */
export interface QuotaReservation {
  readonly tenantId: string;
  /** UTC day the tokens were reserved on: settlement corrects that day, even after midnight. */
  readonly day: number;
  readonly tokens: number;
}

export type QuotaAdmission =
  | (QuotaStatus & { allowed: true; reservation: QuotaReservation })
  | (QuotaStatus & { allowed: false });

/**
 * Per-tenant daily token quota with reservation.
 *
 * `reserve` admits a request while today's counter is below the limit and, in the same atomic
 * step, adds an estimate of the request's size to the counter. `settle` later replaces that
 * estimate with the actual usage. Because concurrent requests see each other's reservations, the
 * final total can exceed the limit by at most one request's actual size (when estimates are upper
 * bounds), regardless of how many requests or replicas race at the boundary.
 *
 * Asynchronous so a shared (Redis-backed) implementation can replace the in-memory one.
 */
export interface QuotaStore {
  /** Read-only view of today's usage. */
  check(tenantId: string, tokensPerDay: number): Promise<QuotaStatus>;
  /** Admits the request if today's usage is below the limit, reserving `estimatedTokens`. */
  reserve(tenantId: string, tokensPerDay: number, estimatedTokens: number): Promise<QuotaAdmission>;
  /** Replaces the reservation with `actualTokens`. Call exactly once per admitted request. */
  settle(reservation: QuotaReservation, actualTokens: number): Promise<void>;
}

export const DAY_MS = 86_400_000;

/** Index of the UTC day containing `epochMs`. */
export function utcDay(epochMs: number): number {
  return Math.floor(epochMs / DAY_MS);
}

export function quotaStatus(used: number, limit: number, day: number): QuotaStatus {
  return {
    allowed: used < limit,
    limit,
    used,
    remaining: Math.max(0, limit - used),
    resetAt: (day + 1) * DAY_MS,
  };
}

/** Single-replica implementation: a counter per tenant for the current UTC day. */
export class InMemoryQuotaStore implements QuotaStore {
  private readonly usage = new Map<string, { day: number; used: number }>();

  constructor(private readonly clock: Clock) {}

  check(tenantId: string, tokensPerDay: number): Promise<QuotaStatus> {
    const day = utcDay(this.clock.now());
    return Promise.resolve(quotaStatus(this.usedOn(tenantId, day), tokensPerDay, day));
  }

  reserve(
    tenantId: string,
    tokensPerDay: number,
    estimatedTokens: number,
  ): Promise<QuotaAdmission> {
    const day = utcDay(this.clock.now());
    const used = this.usedOn(tenantId, day);
    if (used >= tokensPerDay) {
      return Promise.resolve({ ...quotaStatus(used, tokensPerDay, day), allowed: false });
    }
    const tokens = Math.max(0, estimatedTokens);
    this.usage.set(tenantId, { day, used: used + tokens });
    return Promise.resolve({
      ...quotaStatus(used + tokens, tokensPerDay, day),
      allowed: true,
      reservation: { tenantId, day, tokens },
    });
  }

  settle(reservation: QuotaReservation, actualTokens: number): Promise<void> {
    const delta = Math.max(0, actualTokens) - reservation.tokens;
    const entry = this.usage.get(reservation.tenantId);
    // Only the latest day is kept in memory; a reservation from an older day has no counter left
    // to correct.
    if (entry === undefined || entry.day < reservation.day) {
      this.usage.set(reservation.tenantId, { day: reservation.day, used: Math.max(0, delta) });
    } else if (entry.day === reservation.day) {
      entry.used = Math.max(0, entry.used + delta);
    }
    return Promise.resolve();
  }

  private usedOn(tenantId: string, day: number): number {
    const entry = this.usage.get(tenantId);
    return entry?.day === day ? entry.used : 0;
  }
}
