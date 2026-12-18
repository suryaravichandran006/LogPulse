/**
 * Distributed rate limiter backed by PersistenceStore (atomic PostgreSQL upsert in
 * multi-instance deployments, or bounded in-memory sliding/fixed window in local mode).
 */
import { getStore } from "@/db/provider";

interface Bucket {
  count: number;
  resetAt: number;
}

const g = globalThis as typeof globalThis & { __lpRate?: Map<string, Bucket> };
const fallbackBuckets = (g.__lpRate ??= new Map());

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
}

function checkFallbackRateLimit(key: string, limit: number, win: number): RateLimitResult {
  const now = Date.now();
  let b = fallbackBuckets.get(key);
  if (!b || now >= b.resetAt) {
    b = { count: 0, resetAt: now + win };
    fallbackBuckets.set(key, b);
    if (fallbackBuckets.size > 10_000) {
      for (const [k, v] of fallbackBuckets) {
        if (now >= v.resetAt) fallbackBuckets.delete(k);
        if (fallbackBuckets.size <= 5_000) break;
      }
    }
  }
  b.count++;
  return {
    allowed: b.count <= limit,
    limit,
    remaining: Math.max(0, limit - b.count),
    retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
  };
}

export async function checkRateLimit(key: string, maxRequests?: number, windowMs?: number): Promise<RateLimitResult> {
  const limit = maxRequests ?? Math.max(10, Number(process.env.LOGPULSE_RATE_LIMIT_MAX_REQUESTS ?? 120));
  const win = windowMs ?? Math.max(1000, Number(process.env.LOGPULSE_RATE_LIMIT_WINDOW_MS ?? 60000));
  try {
    const store = await getStore();
    return await store.consumeRateLimit(key, limit, win);
  } catch {
    return checkFallbackRateLimit(key, limit, win);
  }
}

export function resetRateLimitsForTests() {
  fallbackBuckets.clear();
}
