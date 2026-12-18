/**
 * In-memory sliding/fixed-window rate limiter for API endpoints.
 * Bounded key table so memory cannot grow unboundedly under IP churn.
 */
interface Bucket {
  count: number;
  resetAt: number;
}

const g = globalThis as typeof globalThis & { __lpRate?: Map<string, Bucket> };
const buckets = (g.__lpRate ??= new Map());

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
}

export function checkRateLimit(key: string, maxRequests?: number, windowMs?: number): RateLimitResult {
  const limit = maxRequests ?? Math.max(10, Number(process.env.LOGPULSE_RATE_LIMIT_MAX_REQUESTS ?? 120));
  const win = windowMs ?? Math.max(1000, Number(process.env.LOGPULSE_RATE_LIMIT_WINDOW_MS ?? 60000));
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now >= b.resetAt) {
    b = { count: 0, resetAt: now + win };
    buckets.set(key, b);
    if (buckets.size > 10_000) {
      for (const [k, v] of buckets) {
        if (now >= v.resetAt) buckets.delete(k);
        if (buckets.size <= 5_000) break;
      }
    }
  }
  b.count++;
  const allowed = b.count <= limit;
  return {
    allowed,
    limit,
    remaining: Math.max(0, limit - b.count),
    retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
  };
}

export function resetRateLimitsForTests() {
  buckets.clear();
}
