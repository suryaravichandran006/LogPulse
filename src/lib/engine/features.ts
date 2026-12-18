import type { AnalysisConfig, LogEvent, LogTemplate, MetricName } from "./types";
import { METRIC_NAMES } from "./types";
import { quantile } from "./util";

export interface MetricAgg {
  mean: number;
  max: number;
  n: number;
  firstEventId: string;
  lastEventId: string;
}

export interface WindowFeat {
  w: number;
  startMs: number;
  endMs: number;
  total: number; // all events incl. metric snapshots
  count: number; // log events excluding metric snapshots
  errorCount: number;
  warnCount: number;
  timeoutCount: number;
  retryCount: number;
  restartCount: number;
  errTemplates: Record<string, number>;
  metrics: Partial<Record<MetricName, MetricAgg>>;
  p95Duration: number | null;
  durationN: number;
}

export interface TraceFailure {
  ts: number;
  traceId: string;
  origin: string;
  services: string[];
  eventIds: string[];
}

export interface FeatureStore {
  events: LogEvent[];
  eventIndex: Map<string, LogEvent>;
  start: number;
  end: number;
  windowMs: number;
  nWindows: number;
  baselineEndMs: number;
  baselineShortened: boolean;
  services: string[];
  perService: Map<string, WindowFeat[]>;
  byService: Map<string, LogEvent[]>;
  templates: Map<string, LogTemplate>;
  errTemplateEvents: Map<string, LogEvent[]>;
  deployments: LogEvent[];
  restarts: LogEvent[];
  traceFailures: TraceFailure[];
  observedDeps: Map<string, number>;
  buildMs: number;
}

const FAIL_TYPES = new Set(["error", "timeout", "upstream_error"]);

export function buildFeatureStore(events: LogEvent[], templates: LogTemplate[], config: AnalysisConfig): FeatureStore {
  const t0 = performance.now();
  let windowMs = config.windowMinutes * 60000;
  const start = events.length ? Math.floor(events[0].timestamp / 60000) * 60000 : 0;
  const end = events.length ? events[events.length - 1].timestamp : 0;
  let nWindows = events.length ? Math.floor((end - start) / windowMs) + 1 : 0;
  // Cap window count on ultra-sparse multi-month logs to prevent OOM
  if (nWindows > 4500 && events.length > 0) {
    const stepMin = Math.ceil((end - start) / 4000 / 60000);
    windowMs = Math.max(windowMs, stepMin * 60000);
    nWindows = Math.floor((end - start) / windowMs) + 1;
  }
  const duration = end - start;
  const baselineMs = config.baselineMinutes * 60000;
  const baselineShortened = duration > 0 && duration < baselineMs;
  const byService = new Map<string, LogEvent[]>();
  const eventIndex = new Map<string, LogEvent>();
  const acc = new Map<string, { feats: WindowFeat[]; durs: Map<number, number[]> }>();
  const errTemplateEvents = new Map<string, LogEvent[]>();
  const deployments: LogEvent[] = [];
  const restarts: LogEvent[] = [];
  const traces = new Map<string, LogEvent[]>();
  const spanSvc = new Map<string, string>();

  for (const e of events) {
    eventIndex.set(e.event_id, e);
    let list = byService.get(e.service_name);
    if (!list) {
      list = [];
      byService.set(e.service_name, list);
      acc.set(e.service_name, {
        feats: Array.from({ length: nWindows }, (_, w) => ({
          w, startMs: start + w * windowMs, endMs: start + (w + 1) * windowMs, total: 0, count: 0, errorCount: 0, warnCount: 0, timeoutCount: 0,
          retryCount: 0, restartCount: 0, errTemplates: {}, metrics: {}, p95Duration: null, durationN: 0,
        })),
        durs: new Map(),
      });
    }
    list.push(e);
    const a = acc.get(e.service_name)!;
    const w = Math.min(nWindows - 1, Math.floor((e.timestamp - start) / windowMs));
    const f = a.feats[w];
    f.total++;
    if (e.event_type === "deployment") deployments.push(e);
    if (e.event_type === "restart") restarts.push(e);
    if (e.event_type === "metric" || METRIC_NAMES.some((m) => e[m] != null)) {
      for (const m of METRIC_NAMES) {
        const v = e[m];
        if (v == null || !Number.isFinite(v)) continue;
        const cur = f.metrics[m];
        if (!cur) f.metrics[m] = { mean: v, max: v, n: 1, firstEventId: e.event_id, lastEventId: e.event_id };
        else {
          cur.mean = (cur.mean * cur.n + v) / (cur.n + 1);
          cur.max = Math.max(cur.max, v);
          cur.n++;
          cur.lastEventId = e.event_id;
        }
      }
    }
    if (e.event_type === "metric") continue;
    f.count++;
    if (e.severity === "error" || e.severity === "fatal") {
      f.errorCount++;
      f.errTemplates[e.template_id] = (f.errTemplates[e.template_id] ?? 0) + 1;
      let l = errTemplateEvents.get(e.template_id);
      if (!l) errTemplateEvents.set(e.template_id, (l = []));
      l.push(e);
    } else if (e.severity === "warn") f.warnCount++;
    if (/time(d)?[ -]?out|deadline exceeded/i.test(e.message)) f.timeoutCount++;
    if (e.event_type === "retry") f.retryCount++;
    if (e.event_type === "restart") f.restartCount++;
    if (e.duration_ms != null) {
      let arr = a.durs.get(w);
      if (!arr) {
        arr = [];
        a.durs.set(w, arr);
      }
      arr.push(e.duration_ms);
    }
    if (e.trace_id) {
      let l = traces.get(e.trace_id);
      if (!l) traces.set(e.trace_id, (l = []));
      l.push(e);
      if (e.span_id) spanSvc.set(`${e.trace_id}|${e.span_id}`, e.service_name);
    }
  }
  const perService = new Map<string, WindowFeat[]>();
  for (const [svc, a] of acc) {
    for (const [w, durs] of a.durs) {
      if (durs.length >= 5) {
        a.feats[w].p95Duration = quantile(durs, 0.95);
        a.feats[w].durationN = durs.length;
      }
    }
    perService.set(svc, a.feats);
  }

  // Trace-based failure origin (deepest own failure in a trace spanning >= 2 services)
  const traceFailures: TraceFailure[] = [];
  const observedDeps = new Map<string, number>();
  for (const [traceId, evs] of traces) {
    for (const e of evs) {
      const parent = e.attributes.parent_span_id;
      if (typeof parent === "string") {
        const ps = spanSvc.get(`${traceId}|${parent}`);
        if (ps && ps !== e.service_name) observedDeps.set(`${ps}->${e.service_name}`, (observedDeps.get(`${ps}->${e.service_name}`) ?? 0) + 1);
      }
    }
    const fails = evs.filter((e) => FAIL_TYPES.has(e.event_type));
    const svcs = [...new Set(fails.map((e) => e.service_name))];
    if (svcs.length < 2) continue;
    const depth = (e: LogEvent): number => {
      let d = 0;
      let p: unknown = e.attributes.parent_span_id;
      while (typeof p === "string" && d < 20) {
        d++;
        const parentEv = evs.find((x) => x.span_id === p);
        p = parentEv?.attributes.parent_span_id;
      }
      return d;
    };
    const own = fails.filter((e) => e.event_type !== "upstream_error" && e.attributes.upstream === undefined);
    if (!own.length) continue;
    own.sort((a, b) => depth(b) - depth(a) || b.timestamp - a.timestamp);
    traceFailures.push({ ts: Math.max(...fails.map((e) => e.timestamp)), traceId, origin: own[0].service_name, services: svcs, eventIds: fails.map((e) => e.event_id).slice(0, 8) });
  }
  traceFailures.sort((a, b) => a.ts - b.ts);

  return {
    events, eventIndex, start, end, windowMs, nWindows, baselineEndMs: start + baselineMs, baselineShortened,
    services: [...byService.keys()].sort(), perService, byService, templates: new Map(templates.map((t) => [t.id, t])),
    errTemplateEvents, deployments, restarts, traceFailures, observedDeps, buildMs: performance.now() - t0,
  };
}

/** Number of windows whose data is fully available at analysis time `asOf`. */
export function availableWindows(store: FeatureStore, asOf: number): number {
  if (asOf >= store.end) return store.nWindows;
  return Math.max(0, Math.min(store.nWindows, Math.floor((asOf - store.start) / store.windowMs)));
}

/** Window value for a monitored key. Returns null when the signal is genuinely missing (never 0). */
export function windowValue(f: WindowFeat, key: string, cfg: AnalysisConfig): number | null {
  switch (key) {
    case "error_log_ratio":
      return f.count >= cfg.minSamplesPerWindow ? f.errorCount / f.count : null;
    case "timeout_count":
      return f.total > 0 ? f.timeoutCount : null;
    case "retry_count":
      return f.total > 0 ? f.retryCount : null;
    case "restart_count": {
      if (f.total === 0) return null;
      return f.restartCount;
    }
    case "p95_duration":
      return f.p95Duration;
    default: {
      const m = f.metrics[key as MetricName];
      return m ? m.mean : null;
    }
  }
}

export function eventsInRange(store: FeatureStore, service: string, from: number, to: number): LogEvent[] {
  const list = store.byService.get(service) ?? [];
  // binary search lower bound
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].timestamp < from) lo = mid + 1;
    else hi = mid;
  }
  const out: LogEvent[] = [];
  for (let i = lo; i < list.length && list[i].timestamp <= to; i++) out.push(list[i]);
  return out;
}
