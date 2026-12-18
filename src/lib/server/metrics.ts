/**
 * In-process operational metrics collector (bounded label cardinality).
 * Exposed to admins via GET /api/v1/metrics and summarized in health telemetry.
 */
interface LatencyStats {
  count: number;
  sumMs: number;
  maxMs: number;
  buckets: { le50: number; le250: number; le1000: number; gt1000: number };
}

interface MetricsState {
  startedAt: string;
  httpRequests: Map<string, number>;
  httpLatency: Map<string, LatencyStats>;
  counters: Record<string, number>;
}

const g = globalThis as typeof globalThis & { __lpMetrics?: MetricsState };

function state(): MetricsState {
  if (!g.__lpMetrics) {
    g.__lpMetrics = {
      startedAt: new Date().toISOString(),
      httpRequests: new Map(),
      httpLatency: new Map(),
      counters: {
        authFailures: 0,
        authSuccesses: 0,
        csrfRejected: 0,
        rateLimitRejected: 0,
        analysisRuns: 0,
        analysisCacheHits: 0,
        analysisCacheMisses: 0,
        evaluationRuns: 0,
        ingestEvents: 0,
        ingestRejected: 0,
        unhandledErrors: 0,
      },
    };
  }
  return g.__lpMetrics;
}

export function incCounter(name: string, delta = 1): void {
  const s = state();
  s.counters[name] = (s.counters[name] ?? 0) + delta;
}

export function recordHttpMetric(routeGroup: string, method: string, status: number, durationMs: number): void {
  const s = state();
  const statusClass = `${Math.floor(status / 100)}xx`;
  const key = `${method} /api/v1/${routeGroup}|${statusClass}`;
  if (s.httpRequests.size < 200 || s.httpRequests.has(key)) {
    s.httpRequests.set(key, (s.httpRequests.get(key) ?? 0) + 1);
  }
  const latKey = `${method} /api/v1/${routeGroup}`;
  let st = s.httpLatency.get(latKey);
  if (!st && s.httpLatency.size < 100) {
    st = { count: 0, sumMs: 0, maxMs: 0, buckets: { le50: 0, le250: 0, le1000: 0, gt1000: 0 } };
    s.httpLatency.set(latKey, st);
  }
  if (st) {
    st.count++;
    st.sumMs += durationMs;
    if (durationMs > st.maxMs) st.maxMs = durationMs;
    if (durationMs <= 50) st.buckets.le50++;
    else if (durationMs <= 250) st.buckets.le250++;
    else if (durationMs <= 1000) st.buckets.le1000++;
    else st.buckets.gt1000++;
  }
}

export function getMetricsSnapshot() {
  const s = state();
  const mem = process.memoryUsage();
  return {
    startedAt: s.startedAt,
    uptimeSec: Math.round(process.uptime()),
    memoryMb: {
      rss: Math.round((mem.rss / 1048576) * 10) / 10,
      heapUsed: Math.round((mem.heapUsed / 1048576) * 10) / 10,
      heapTotal: Math.round((mem.heapTotal / 1048576) * 10) / 10,
    },
    counters: { ...s.counters },
    httpRequests: Object.fromEntries(s.httpRequests),
    httpLatency: Object.fromEntries(
      [...s.httpLatency.entries()].map(([k, v]) => [
        k,
        {
          count: v.count,
          avgMs: v.count ? Math.round((v.sumMs / v.count) * 10) / 10 : 0,
          maxMs: Math.round(v.maxMs * 10) / 10,
          buckets: v.buckets,
        },
      ]),
    ),
  };
}
