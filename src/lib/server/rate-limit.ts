/** PostgreSQL is authoritative in distributed mode. Local single-node mode uses bounded process state. */
import { getStore } from "@/db/provider";

interface Bucket {
  count: number;
  resetAt: number;
}
type Decision = {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
};

export type RateLimitResult = Decision & { unavailable?: true };
const localCapacity = 10_000;
const g = globalThis as typeof globalThis & { __lpRate?: Map<string, Bucket> };
const buckets = (g.__lpRate ??= new Map());
let nextCapacitySweep = 0;

function unavailable(limit = 0): RateLimitResult {
  return { allowed: false, unavailable: true, limit, remaining: 0, retryAfterSec: 5 };
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function localDecision(key: string, limit: number, win: number): RateLimitResult {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    if (!bucket && buckets.size >= localCapacity) {
      if (now >= nextCapacitySweep) {
        nextCapacitySweep = Infinity;
        for (const [id, item] of buckets) {
          if (now >= item.resetAt) buckets.delete(id);
          else nextCapacitySweep = Math.min(nextCapacitySweep, item.resetAt);
        }
      }
      // Preserve counters already in their active window; do not evict another
      // caller's bucket to make room for a new identity.
      if (buckets.size >= localCapacity) return unavailable(limit);
    }
    bucket = { count: 0, resetAt: now + win };
    buckets.set(key, bucket);
    nextCapacitySweep = Math.min(nextCapacitySweep, bucket.resetAt);
  }
  const allowed = bucket.count < limit;
  if (allowed) bucket.count++;
  return {
    allowed,
    limit,
    remaining: Math.max(0, limit - bucket.count),
    retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
  };
}

export async function checkRateLimit(key: string, maxRequests?: number, windowMs?: number): Promise<RateLimitResult> {
  const defaultLimit = Number(process.env.LOGPULSE_RATE_LIMIT_MAX_REQUESTS ?? 120);
  const defaultWindow = Number(process.env.LOGPULSE_RATE_LIMIT_WINDOW_MS ?? 60000);
  const mode = (process.env.LOGPULSE_STORAGE_MODE ?? (process.env.NODE_ENV === "production" ? "postgres" : "auto")).toLowerCase();
  if (!positiveInteger(defaultLimit) || defaultLimit > 1_000_000 ||
      !positiveInteger(defaultWindow) || defaultWindow < 1000 || defaultWindow > 86_400_000 ||
      !["local", "auto", "postgres"].includes(mode)) return unavailable();

  const limit = maxRequests ?? defaultLimit;
  const win = windowMs ?? defaultWindow;
  if (!positiveInteger(limit) || limit > 1_000_000 || !positiveInteger(win) || win > 86_400_000) return unavailable();

  try {
    const store = await getStore();
    if (store.mode === "postgres") return await store.consumeRateLimit(key, limit, win);
    // Explicit single-node mode (including production-like local smoke runs)
    // is an intentional backend, never a failover from a configured database.
    if (mode === "local" ||
      (mode === "auto" && process.env.NODE_ENV !== "production" && !process.env.DATABASE_URL)) {
      return localDecision(key, limit, win);
    }
  } catch {
    // Deliberately do not transition from PostgreSQL to process-local counters
    // on a failure. In particular, never reset or fragment budgets by replica.
  }
  return unavailable(limit);
}

export function resetRateLimitsForTests() {
  buckets.clear();
  nextCapacitySweep = 0;
}
