/**
 * Seeded synthetic telemetry generator for a distributed e-commerce style system.
 * ALL DATA PRODUCED HERE IS SYNTHETIC. Ground truth is returned separately and is only
 * consumed by the evaluation module / replay scoring - never by the analysis agents.
 */
import { DEMO_DEPENDENCIES, DEMO_SERVICES } from "./topology";
import type { GroundTruth, HypothesisType, MetricName } from "./types";
import { hashString, mulberry32 } from "./util";

export const SCENARIO_START = Date.UTC(2025, 2, 10, 8, 0, 0);
export const SCENARIO_MINUTES = 360;
export const SCENARIO_BASELINE_MIN = 90;

interface Effect {
  service: string; // "*" for global traffic
  metric: MetricName | "impact" | "traffic";
  start: number;
  end: number;
  delta: number;
  power?: number;
  until?: number;
  decayEnd?: number;
}
interface LogEffect {
  service: string;
  level: "INFO" | "WARN" | "ERROR";
  msg: string;
  code?: string;
  start: number;
  end: number;
  delta: number; // events per minute at peak
  power?: number;
  until?: number;
  decayEnd?: number;
}
interface ScenarioDef {
  id: string;
  name: string;
  description: string;
  category: string;
  root: string | null;
  rootType: HypothesisType | null;
  benign?: boolean;
  effects: Effect[];
  logEffects: LogEffect[];
  deployments: { t: number; service: string; version: string; msg: string }[];
  restarts: { t: number; service: string; msg: string; startedMsg: string; version?: string }[];
  faults: Record<string, string[]>;
  notes: string;
}

export interface ScenarioMeta {
  id: string;
  datasetId: string;
  name: string;
  description: string;
  category: string;
}

const eff = (service: string, metric: Effect["metric"], start: number, end: number, delta: number, extra: Partial<Effect> = {}): Effect => ({ service, metric, start, end, delta, ...extra });
const lg = (service: string, level: LogEffect["level"], msg: string, start: number, end: number, delta: number, extra: Partial<LogEffect> = {}): LogEffect => ({ service, level, msg, start, end, delta, ...extra });

const DEFS: ScenarioDef[] = [
  {
    id: "memory-leak", name: "A · Memory leak (Payment Service)", category: "Resource exhaustion",
    description: "Payment Service heap grows steadily, GC pauses lengthen, latency and timeouts rise, then the container is OOM-killed.",
    root: "payment-service", rootType: "memory_leak",
    effects: [
      eff("payment-service", "memory_usage", 125, 262, 47, { power: 1.3, until: 262, decayEnd: 266 }),
      eff("payment-service", "gc_pause_ms", 135, 262, 380, { power: 1.5, until: 262, decayEnd: 266 }),
      eff("payment-service", "response_time", 165, 255, 250, { power: 2, until: 262, decayEnd: 268 }),
      eff("payment-service", "impact", 200, 262, 1, { power: 1.1, until: 262, decayEnd: 272 }),
    ],
    logEffects: [
      lg("payment-service", "ERROR", "Request timed out after {n}ms waiting for worker thread", 190, 262, 2.5, { power: 1.2, code: "E5040", until: 262, decayEnd: 266 }),
      lg("payment-service", "ERROR", "java.lang.OutOfMemoryError: Java heap space while allocating request buffer", 240, 262, 1.5, { code: "E5001", until: 262, decayEnd: 264 }),
    ],
    deployments: [],
    restarts: [{ t: 262, service: "payment-service", msg: "Container terminated: OOMKilled (exit code 137), restarting", startedMsg: "Service started after restart, heap reset" }],
    faults: { "payment-service": ["java.lang.OutOfMemoryError: Java heap space while allocating request buffer", "Payment authorization failed: worker pool exhausted"] },
    notes: "Gradual heap growth with GC pressure preceding OOM restart.",
  },
  {
    id: "db-pool", name: "B · Database connection pool exhaustion", category: "Dependency saturation",
    description: "PostgreSQL connection pool saturates; query latency rises and every dependent service starts timing out.",
    root: "postgres-db", rootType: "connection_pool_exhaustion",
    effects: [
      eff("postgres-db", "connection_pool_usage", 130, 255, 45, { power: 1.4, until: 285, decayEnd: 310 }),
      eff("postgres-db", "response_time", 150, 255, 120, { power: 2, until: 285, decayEnd: 310 }),
      eff("postgres-db", "cpu_usage", 150, 255, 25, { power: 1.3, until: 285, decayEnd: 310 }),
      eff("postgres-db", "impact", 215, 250, 0.85, { until: 285, decayEnd: 310 }),
    ],
    logEffects: [
      lg("postgres-db", "WARN", "Slow query detected: duration={n}ms statement=SELECT o.* FROM orders o WHERE o.status = $1", 160, 255, 1.5, { power: 1.2, until: 285, decayEnd: 305 }),
      lg("postgres-db", "ERROR", "Cannot acquire connection from pool: all connections in use (active=100/100)", 225, 255, 3, { code: "E5301", until: 285, decayEnd: 305 }),
    ],
    deployments: [], restarts: [],
    faults: { "postgres-db": ["Cannot acquire connection from pool: all connections in use (active=100/100)", "FATAL: remaining connection slots are reserved for non-replication superuser connections"] },
    notes: "Pool saturation propagates as timeouts to all database clients.",
  },
  {
    id: "cascade", name: "C · Cascading failure (Inventory upstream)", category: "Dependency propagation",
    description: "Inventory Service begins failing; Order Service retries amplify load, queue backlog grows and downstream services degrade.",
    root: "inventory-service", rootType: "cascading_failure",
    effects: [
      eff("inventory-service", "response_time", 150, 195, 400, { power: 2, until: 255, decayEnd: 290 }),
      eff("inventory-service", "impact", 165, 195, 1, { until: 255, decayEnd: 290 }),
      eff("message-queue", "queue_depth", 175, 255, 3200, { power: 1.2, until: 255, decayEnd: 300 }),
      eff("message-queue", "impact", 205, 240, 0.4, { until: 255, decayEnd: 290 }),
    ],
    logEffects: [
      lg("inventory-service", "ERROR", "Failed to reserve stock: warehouse API returned 503", 165, 195, 4, { code: "E5031", until: 255, decayEnd: 290 }),
      lg("order-service", "WARN", "Retrying inventory reservation (attempt {a}/3) after failure", 170, 200, 5, { until: 255, decayEnd: 290 }),
      lg("notification-service", "WARN", "Delayed delivery: waiting on queue lag={n}s", 210, 245, 2, { until: 255, decayEnd: 290 }),
    ],
    deployments: [], restarts: [],
    faults: { "inventory-service": ["Failed to reserve stock: warehouse API returned 503"] },
    notes: "Initiating service is Inventory; Order, Gateway, queue consumers are secondary.",
  },
  {
    id: "disk", name: "D · Disk exhaustion (PostgreSQL)", category: "Resource exhaustion",
    description: "Database volume fills steadily, WAL writes slow, warnings increase and writes finally fail with no space left on device.",
    root: "postgres-db", rootType: "disk_exhaustion",
    effects: [
      eff("postgres-db", "disk_usage", 110, 262, 38, { power: 1.1, until: 275, decayEnd: 285 }),
      eff("postgres-db", "response_time", 190, 262, 80, { power: 2, until: 275, decayEnd: 290 }),
      eff("postgres-db", "impact", 238, 268, 0.8, { until: 275, decayEnd: 295 }),
    ],
    logEffects: [
      lg("postgres-db", "WARN", "Slow fsync: WAL write took {n}ms", 195, 262, 3, { power: 1.3, until: 275, decayEnd: 290 }),
      lg("postgres-db", "ERROR", 'could not extend file "base/16384/2619": No space left on device', 245, 275, 3, { code: "E5507", until: 275, decayEnd: 290 }),
    ],
    deployments: [], restarts: [],
    faults: { "postgres-db": ['could not extend file "base/16384/2619": No space left on device'] },
    notes: "Storage failure at the database tier.",
  },
  {
    id: "deploy-regression", name: "E · Deployment regression (Order Service)", category: "Change-induced",
    description: "Order Service v2.8.1 is deployed; previously unseen error templates appear and latency/error rates rise until rollback.",
    root: "order-service", rootType: "deployment_regression",
    effects: [
      eff("order-service", "response_time", 175, 215, 250, { until: 300, decayEnd: 306 }),
      eff("order-service", "impact", 178, 215, 0.55, { until: 300, decayEnd: 310 }),
    ],
    logEffects: [
      lg("order-service", "ERROR", "NullPointerException in PricingRuleEvaluator.apply: rule 'bundle-discount' missing config", 172, 190, 2, { code: "E4102", until: 300, decayEnd: 306 }),
      lg("order-service", "WARN", "Deprecated payload field 'discount_code' rejected: validation failed", 172, 195, 3, { code: "E4107", until: 300, decayEnd: 306 }),
    ],
    deployments: [
      { t: 170, service: "order-service", version: "2.8.1", msg: "Deployment v2.8.1 rolled out to production (rolling update completed, 4/4 instances healthy)" },
      { t: 300, service: "order-service", version: "2.8.0", msg: "Rollback to v2.8.0 completed (4/4 instances healthy)" },
    ],
    restarts: [],
    faults: { "order-service": ["NullPointerException in PricingRuleEvaluator.apply: rule 'bundle-discount' missing config"] },
    notes: "Behavioural change follows a deployment; temporal correlation is not proof.",
  },
  {
    id: "queue-backlog", name: "F · Queue backlog", category: "Capacity",
    description: "Message arrival rate exceeds consumer capacity; queue depth grows, job delay rises and notification workflows are delayed.",
    root: "message-queue", rootType: "queue_backlog",
    effects: [
      eff("message-queue", "queue_depth", 120, 255, 4200, { power: 1.6, until: 285, decayEnd: 320 }),
      eff("background-worker", "cpu_usage", 130, 220, 45, { until: 285, decayEnd: 320 }),
      eff("background-worker", "response_time", 140, 255, 2500, { power: 1.5, until: 285, decayEnd: 320 }),
      eff("message-queue", "impact", 235, 275, 0.7, { until: 285, decayEnd: 320 }),
    ],
    logEffects: [
      lg("background-worker", "WARN", "Job processing delay: oldest message age={n}s", 150, 255, 2, { power: 1.3, until: 285, decayEnd: 320 }),
      lg("notification-service", "WARN", "Notification delivery delayed: queue lag={n}s exceeds SLA", 225, 275, 2, { until: 285, decayEnd: 320 }),
      lg("message-queue", "ERROR", "Consumer lag exceeds high watermark: backlog={n} messages; producers throttled", 235, 275, 2.5, { code: "E5601", until: 285, decayEnd: 320 }),
    ],
    deployments: [], restarts: [],
    faults: { "message-queue": ["Consumer lag exceeds high watermark: backlog={n} messages; producers throttled"] },
    notes: "Producer rate exceeds consumer throughput.",
  },
  {
    id: "traffic-spike", name: "G · Benign traffic spike (no incident)", category: "Benign",
    description: "Request volume rises ~2.8x for about 45 minutes. Resource use scales proportionally; errors and latency stay within normal limits.",
    root: null, rootType: null, benign: true,
    effects: [eff("*", "traffic", 200, 215, 1.8, { until: 245, decayEnd: 262 })],
    logEffects: [], deployments: [], restarts: [], faults: {},
    notes: "Negative control: a correct system should not escalate this to an incident.",
  },
  {
    id: "auth-degradation", name: "H · Authentication dependency degradation", category: "Shared dependency",
    description: "Auth latency rises and login failures increase; gateway, user and order services report authorization errors from the shared dependency.",
    root: "auth-service", rootType: "dependency_degradation",
    effects: [
      eff("auth-service", "response_time", 140, 225, 700, { power: 1.7, until: 285, decayEnd: 305 }),
      eff("auth-service", "cpu_usage", 140, 225, 40, { power: 1.2, until: 285, decayEnd: 305 }),
      eff("auth-service", "impact", 205, 235, 0.8, { until: 285, decayEnd: 305 }),
    ],
    logEffects: [
      lg("auth-service", "WARN", "Thread pool 'auth-exec' saturated: active={n}/{n}, queued={n}", 150, 225, 1.5, { power: 1.3, until: 285, decayEnd: 305 }),
      lg("auth-service", "ERROR", "Login failed for user bob.nguyen@example.com: authentication backend unavailable (password=hunter2)", 205, 235, 3, { code: "E1203", until: 285, decayEnd: 305 }),
    ],
    deployments: [], restarts: [],
    faults: { "auth-service": ["Login failed for user bob.nguyen@example.com: authentication backend unavailable (password=hunter2)", "Token validation failed: session lookup exceeded 2000ms"] },
    notes: "Common dependency is the Authentication Service.",
  },
];

export const SCENARIOS: ScenarioMeta[] = DEFS.map((d) => ({ id: d.id, datasetId: `demo-${d.id}`, name: d.name, description: d.description, category: d.category }));

interface Base { rate: number; cpu: number; mem: number; disk: number; rt: number; err: number; gc?: number; pool?: number; queue?: number }
const BASE: Record<string, Base> = {
  "api-gateway": { rate: 120, cpu: 28, mem: 46, disk: 35, rt: 45, err: 0.004, gc: 8 },
  "auth-service": { rate: 60, cpu: 25, mem: 42, disk: 30, rt: 35, err: 0.003, gc: 7 },
  "user-service": { rate: 40, cpu: 22, mem: 48, disk: 32, rt: 55, err: 0.004, gc: 9 },
  "payment-service": { rate: 25, cpu: 30, mem: 50, disk: 33, rt: 120, err: 0.003, gc: 10 },
  "order-service": { rate: 30, cpu: 27, mem: 47, disk: 34, rt: 90, err: 0.004, gc: 9 },
  "inventory-service": { rate: 35, cpu: 20, mem: 44, disk: 31, rt: 60, err: 0.004, gc: 8 },
  "notification-service": { rate: 15, cpu: 12, mem: 38, disk: 30, rt: 80, err: 0.006, gc: 6 },
  "postgres-db": { rate: 300, cpu: 35, mem: 55, disk: 58, rt: 6, err: 0.002, pool: 52 },
  "redis-cache": { rate: 500, cpu: 15, mem: 40, disk: 20, rt: 1.2, err: 0.001 },
  "message-queue": { rate: 80, cpu: 18, mem: 45, disk: 30, rt: 4, err: 0.002, queue: 25 },
  "background-worker": { rate: 20, cpu: 30, mem: 52, disk: 28, rt: 400, err: 0.005, gc: 9 },
};

type Span = [string, number];
const ROUTES: { w: number; entry: string; spans: Span[] }[] = [
  { w: 0.25, entry: "POST /api/v1/login", spans: [["api-gateway", -1], ["auth-service", 0], ["redis-cache", 1], ["postgres-db", 1]] },
  { w: 0.25, entry: "GET /api/v1/profile", spans: [["api-gateway", -1], ["user-service", 0], ["auth-service", 1], ["postgres-db", 1], ["redis-cache", 1]] },
  { w: 0.5, entry: "POST /api/v1/checkout", spans: [["api-gateway", -1], ["order-service", 0], ["auth-service", 1], ["inventory-service", 1], ["postgres-db", 3], ["payment-service", 1], ["postgres-db", 5], ["message-queue", 1]] },
];
const ASYNC_ROUTE: Span[] = [["message-queue", -1], ["notification-service", 0], ["background-worker", 0], ["postgres-db", 2]];
const OPS: Record<string, string[]> = {
  "api-gateway": ["route"], "auth-service": ["POST /auth/verify", "GET /auth/session/{id}"], "user-service": ["GET /users/{id}"],
  "payment-service": ["POST /payments/authorize"], "order-service": ["POST /orders"], "inventory-service": ["POST /inventory/reserve"],
  "notification-service": ["POST /notifications/send"], "postgres-db": ["query SELECT", "query INSERT", "query UPDATE"], "redis-cache": ["GET key", "SET key"],
  "message-queue": ["publish order.created", "consume order.created"], "background-worker": ["job order.fulfil"],
};
const ROUTINE: { level: string; msg: string; p: number }[] = [
  { level: "INFO", msg: "Health check passed", p: 0.35 },
  { level: "ERROR", msg: "Internal error while processing request", p: 0.05 },
  { level: "INFO", msg: "Configuration reloaded from config-server revision {n}", p: 0.08 },
  { level: "WARN", msg: "Cache hit ratio below target: 0.{n}", p: 0.12 },
  { level: "WARN", msg: "Slow request detected: duration={n}ms exceeds soft limit", p: 0.15 },
  { level: "WARN", msg: "Client connection reset by peer", p: 0.12 },
  { level: "INFO", msg: "Garbage collection completed pause={g}ms", p: 0.1 },
  { level: "WARN", msg: "TLS certificate expires in 29 days", p: 0.04 },
  { level: "WARN", msg: "Retrying transient connection error (attempt 1/3), recovered", p: 0.06 },
];

function evalEffect(e: { start: number; end: number; delta: number; power?: number; until?: number; decayEnd?: number }, t: number): number {
  if (t < e.start) return 0;
  if (t < e.end) return e.delta * Math.pow((t - e.start) / (e.end - e.start), e.power ?? 1);
  if (e.until === undefined || t <= e.until) return e.delta;
  if (e.decayEnd !== undefined && t < e.decayEnd) return e.delta * (1 - (t - e.until) / (e.decayEnd - e.until));
  return 0;
}

export type RawRecord = Record<string, string | number | boolean | null>;

export function generateScenario(id: string): { records: RawRecord[]; truth: GroundTruth; meta: ScenarioMeta } | null {
  const def = DEFS.find((d) => d.id === id);
  if (!def) return null;
  const rng = mulberry32(hashString(`logpulse:${def.id}`));
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join("");
  const ri = (lo: number, hi: number) => Math.floor(lo + rng() * (hi - lo + 1));
  const cnt = (rate: number) => (rate <= 0 ? 0 : Math.floor(rate) + (rng() < rate - Math.floor(rate) ? 1 : 0));
  const fill = (m: string, v = 0) =>
    m.replace(/\{n\}/g, () => String(ri(120, 2400))).replace(/\{a\}/g, () => String(ri(1, 3))).replace(/\{g\}/g, () => String(ri(6, 24))).replace(/\{v\}/g, String(Math.round(v)));
  const iso = (ms: number) => new Date(ms).toISOString();

  const services = Object.keys(DEMO_SERVICES);
  const deps = new Map<string, string[]>();
  for (const d of DEMO_DEPENDENCIES) deps.set(d.from, [...(deps.get(d.from) ?? []), d.to]);
  const byKey = new Map<string, Effect[]>();
  for (const e of def.effects) {
    const k = `${e.service}|${e.metric}`;
    byKey.set(k, [...(byKey.get(k) ?? []), e]);
  }
  const sum = (service: string, metric: string, t: number) => (byKey.get(`${service}|${metric}`) ?? []).reduce((a, e) => a + evalEffect(e, t), 0);

  const versions: Record<string, string> = {};
  for (const s of services) versions[s] = "1.0.0";
  versions["payment-service"] = "3.2.0";
  versions["order-service"] = "2.8.0";
  versions["notification-service"] = "1.14.1";
  const deployments = [{ t: 60, service: "notification-service", version: "1.14.2", msg: "Deployment v1.14.2 completed successfully (rolling update, 2/2 instances healthy)" }, ...def.deployments];

  const records: RawRecord[] = [];
  const effPrev: Record<string, number> = Object.fromEntries(services.map((s) => [s, 0]));
  const rootErr: number[] = [];
  const maxEff: Record<string, number> = Object.fromEntries(services.map((s) => [s, 0]));

  const push = (service: string, ms: number, level: string, message: string, extra: RawRecord = {}) => {
    records.push({
      timestamp: iso(ms), service, level, message, host: `${service}-${hashString(service + Math.floor(ms / 7e5)) % 2}`,
      version: versions[service], region: "eu-central-1", environment: "production", ...extra,
    });
  };

  for (let t = 0; t < SCENARIO_MINUTES; t++) {
    const tickMs = SCENARIO_START + t * 60000;
    for (const dep of deployments) if (dep.t === t) versions[dep.service] = dep.version;
    const traffic = Math.max(0.2, 1 + 0.08 * Math.sin((2 * Math.PI * t) / 240) + sum("*", "traffic", t) + 0.02 * gauss());
    const direct: Record<string, number> = {};
    const effNow: Record<string, number> = {};
    for (const s of services) {
      direct[s] = Math.min(1, sum(s, "impact", t));
      let prop = 0;
      for (const d of deps.get(s) ?? []) prop = Math.max(prop, 0.75 * effPrev[d]);
      effNow[s] = Math.max(direct[s], prop);
      maxEff[s] = Math.max(maxEff[s], effNow[s]);
    }
    const M: Record<string, Record<string, number>> = {};
    const ownErr: Record<string, number> = {};
    for (const s of services) {
      const b = BASE[s];
      const e = effNow[s];
      const m: Record<string, number> = {
        request_rate: Math.max(0, b.rate * traffic * (1 + 0.03 * gauss())),
        cpu_usage: Math.min(100, Math.max(1, b.cpu * (0.6 + 0.4 * traffic) + sum(s, "cpu_usage", t) + 1.2 * gauss() + 6 * e)),
        memory_usage: Math.min(100, b.mem + 1.2 * (traffic - 1) + sum(s, "memory_usage", t) + 0.5 * gauss()),
        disk_usage: Math.min(100, b.disk + t * 0.003 + sum(s, "disk_usage", t) + 0.15 * gauss()),
        response_time: Math.max(0.3, (b.rt * (1 + 0.1 * (traffic - 1)) * (1 + 5 * Math.pow(e, 1.3)) + sum(s, "response_time", t)) * (1 + 0.04 * gauss())),
        error_rate: Math.min(1, Math.max(0, b.err * (1 + 0.15 * gauss()) + 0.35 * Math.pow(e, 1.4) + sum(s, "error_rate", t))),
      };
      if (b.gc !== undefined) m.gc_pause_ms = Math.max(1, b.gc + sum(s, "gc_pause_ms", t) + 0.8 * gauss());
      if (b.pool !== undefined) m.connection_pool_usage = Math.min(100, b.pool + 5 * (traffic - 1) + sum(s, "connection_pool_usage", t) + 1.2 * gauss());
      if (b.queue !== undefined) m.queue_depth = Math.max(0, b.queue * traffic + sum(s, "queue_depth", t) + 3 * gauss());
      M[s] = m;
      ownErr[s] = Math.min(1, Math.max(0, b.err + 0.35 * Math.pow(direct[s], 1.4) + sum(s, "error_rate", t)));
      const rec: RawRecord = { kind: "metric" };
      for (const [k, v] of Object.entries(m)) rec[k] = Math.round(v * 1000) / 1000;
      push(s, tickMs + ri(0, 2000), "INFO", "metrics snapshot", rec);
    }
    if (def.root) rootErr.push(M[def.root].error_rate);

    // Traced requests
    const evalTrace = (spans: Span[], entry: string, tms: number) => {
      const traceId = hex(32);
      const ids = spans.map(() => hex(16));
      const off: number[] = [];
      spans.forEach(([, p], i) => (off[i] = (p < 0 ? 0 : off[p]) + ri(3, 15)));
      const failed: boolean[] = spans.map(() => false);
      const failedChild: (string | null)[] = spans.map(() => null);
      for (let i = spans.length - 1; i >= 0; i--) {
        const [s, p] = spans[i];
        const own = rng() < ownErr[s];
        const prop = failedChild[i] !== null && rng() < 0.8;
        failed[i] = own || prop;
        if (failed[i] && p >= 0) failedChild[p] = failedChild[p] ?? s;
        const ownShare = effNow[s] > 0 ? direct[s] / effNow[s] : 1;
        const base: RawRecord = { trace_id: traceId, span_id: ids[i], parent_span_id: p >= 0 ? ids[p] : null };
        const when = tms + off[i];
        if (failed[i]) {
          if (own && (failedChild[i] === null || rng() < ownShare)) {
            const faults = direct[s] > 0.05 ? def.faults[s] : undefined;
            const msg = faults ? fill(faults[ri(0, faults.length - 1)]) : "Internal error while processing request";
            push(s, when, "ERROR", msg, { ...base, status_code: 500, duration_ms: Math.round(M[s].response_time * (1.5 + rng())), error_code: faults ? def.logEffects.find((l) => l.service === s && l.level === "ERROR")?.code ?? "E5000" : "E5000" });
          } else {
            const callee = failedChild[i] ?? (deps.get(s) ?? []).sort((a, b) => effNow[b] - effNow[a])[0] ?? "dependency";
            const why = callee === "auth-service" ? "authorization check returned 503" : rng() < 0.55 ? `request timed out after ${ri(900, 5000)}ms` : "received HTTP 503";
            push(s, when, "ERROR", `Upstream call to ${callee} failed: ${why}`, { ...base, status_code: 503, duration_ms: Math.round(M[s].response_time * (1.3 + rng())), error_code: "E5030", upstream: callee });
          }
        } else {
          const ops = OPS[s];
          const op = s === "api-gateway" ? entry : ops[ri(0, ops.length - 1)];
          push(s, when, "INFO", `${op.replace("{id}", String(ri(1000, 99999)))} completed status=200 duration=${Math.round(M[s].response_time * Math.exp(0.25 * gauss()))}ms`, { ...base, status_code: 200 });
        }
      }
    };
    const nReq = Math.max(1, cnt(traffic * 5));
    for (let r = 0; r < nReq; r++) {
      let x = rng();
      const route = ROUTES.find((rt) => (x -= rt.w) < 0) ?? ROUTES[2];
      evalTrace(route.spans, route.entry, tickMs + ri(0, 58000));
    }
    for (let r = 0; r < Math.max(1, cnt(traffic * 2)); r++) evalTrace(ASYNC_ROUTE, "", tickMs + ri(0, 58000));

    // Routine background logs (present in normal operation)
    for (const s of services) {
      for (const rt of ROUTINE) if (rng() < rt.p * 0.35) push(s, tickMs + ri(0, 59000), rt.level, fill(rt.msg), {});
      const m = M[s];
      if (m.gc_pause_ms > 60 && rng() < Math.min(1, (m.gc_pause_ms - 60) / 200)) push(s, tickMs + ri(0, 59000), "WARN", `Long GC pause detected: pause=${Math.round(m.gc_pause_ms)}ms heap=${Math.round(m.memory_usage)}%`);
      if (m.connection_pool_usage > 75 && rng() < (m.connection_pool_usage - 75) / 25) push(s, tickMs + ri(0, 59000), "WARN", `Connection pool usage at ${Math.round(m.connection_pool_usage)}% (threshold 75%)`);
      if (m.disk_usage > 80 && rng() < ((m.disk_usage - 80) / 20) * 0.8) push(s, tickMs + ri(0, 59000), "WARN", `Disk usage at ${Math.round(m.disk_usage)}% on /var/lib/data`);
      if (m.queue_depth > 500 && rng() < 0.6) push(s, tickMs + ri(0, 59000), "WARN", `Queue depth ${Math.round(m.queue_depth)} exceeds high watermark 500`);
    }
    for (const le of def.logEffects) {
      const rate = evalEffect(le, t);
      const n = cnt(rate);
      for (let i = 0; i < n; i++) push(le.service, tickMs + ri(0, 59000), le.level, fill(le.msg, M[le.service]?.queue_depth ?? 0), le.code ? { error_code: le.code } : {});
    }
    for (const dep of deployments) if (dep.t === t) push(dep.service, tickMs + 5000, "INFO", dep.msg, { event_type: "deployment" });
    for (const r of def.restarts) {
      if (r.t === t) push(r.service, tickMs + 10000, "ERROR", r.msg);
      if (r.t + 3 === t) push(r.service, tickMs + 10000, "INFO", r.startedMsg);
    }
    if (t === 1) push("postgres-db", tickMs + 3000, "INFO", "Configuration loaded: db_url=postgres://app_user:Sup3rS3cret@postgres-db:5432/shop max_connections=100");
    if (t % 45 === 3) push("auth-service", tickMs + 4000, "INFO", "Token refresh for user alice.martin@example.com Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJl");
    for (const s of services) effPrev[s] = effNow[s];
  }

  // Ground truth (kept separate from analysis inputs)
  const nonTraffic = def.effects.filter((e) => e.metric !== "traffic");
  let onsetMs: number | null = null;
  if (def.root) {
    const warnStart = Math.min(...nonTraffic.map((e) => e.start));
    for (let t = warnStart; t < SCENARIO_MINUTES - 1; t++) {
      if (rootErr[t] >= 0.05 && rootErr[t + 1] >= 0.05) {
        onsetMs = SCENARIO_START + t * 60000;
        break;
      }
    }
  }
  const spike = def.effects.find((e) => e.metric === "traffic");
  const truth: GroundTruth = {
    scenarioId: def.id,
    label: def.name,
    hasIncident: !!def.root,
    benign: !!def.benign,
    rootCauseService: def.root,
    rootCauseType: def.rootType,
    warningStartMs: nonTraffic.length ? SCENARIO_START + Math.min(...nonTraffic.map((e) => e.start)) * 60000 : spike ? SCENARIO_START + spike.start * 60000 : null,
    onsetMs,
    recoveryEndMs: SCENARIO_START + Math.max(...def.effects.map((e) => e.decayEnd ?? e.until ?? e.end)) * 60000,
    affectedServices: services.filter((s) => maxEff[s] >= 0.3),
    baselineEndMs: SCENARIO_START + SCENARIO_BASELINE_MIN * 60000,
    notes: def.notes,
  };
  return { records, truth, meta: SCENARIOS.find((s) => s.id === id)! };
}
