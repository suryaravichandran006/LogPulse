/**
 * Orchestrator: builds the analysis context for a dataset and runs the agent pipeline.
 * Pipeline: Log Intelligence → Correlation & RCA → Predictive Risk → Remediation → Advisor.
 * `analyzeAt(ctx, asOf)` is strictly causal: only windows completed at or before `asOf` are inspected.
 */
import type {
  ActivityEntry, AgentExecution, AgentMessage, AgentName, AgentTraceSpan, Anomaly, AnalysisConfig, AnalysisResult, DatasetSummary, Evidence, GroundTruth, HealthStatus, Incident, IngestionReport,
  LogEvent, LogTemplate, Prediction, Recommendation, ServiceHealth, ServiceRisk, TopologyEdge, BenignNote,
} from "./types";
import { ALGORITHM_VERSION, configHash } from "./config";
import { availableWindows, buildFeatureStore, type FeatureStore } from "./features";
import { anomaliesAsOf, detect, type Detection } from "./detect";
import { buildEvidenceGraph, correlate } from "./correlate";
import { predict, riskClassOf } from "./predict";
import { getTrainedFailureModel } from "./ml-model-cache";
import { getLlmConfig } from "./llm";
import { recommend } from "./remediate";
import { buildAdjacency, serviceConfig, serviceLabel, TIER_WEIGHT, transitive, WORKFLOWS } from "./topology";
import { clamp, round, shortHash } from "./util";

export interface DatasetInput {
  dataset: DatasetSummary;
  events: LogEvent[];
  templates: LogTemplate[];
  report: IngestionReport;
  truth?: GroundTruth | null;
}

interface Core {
  eff: number;
  anomalies: Anomaly[];
  evidence: Record<string, Evidence>;
  benign: BenignNote[];
  incidents: Incident[];
  edges: TopologyEdge[];
  risks: Map<string, ServiceRisk>;
  predictions: Prediction[];
  lastData: Map<string, number | null>;
  agents: AgentExecution[];
  failed: string[];
  runId: string;
  createdAt: string;
  hasEvidence: boolean;
}

export interface PipelineContext {
  input: DatasetInput;
  config: AnalysisConfig;
  hash: string;
  store: FeatureStore;
  det: Detection;
  buildMs: { features: number; detect: number };
  cores: Map<string, Core>;
  full: Map<string, AnalysisResult>;
}

export function buildContext(input: DatasetInput, config: AnalysisConfig): PipelineContext {
  const store = buildFeatureStore(input.events, input.templates, config);
  const det = detect(store, config);
  return { input, config, hash: configHash(config), store, det, buildMs: { features: store.buildMs, detect: det.buildMs }, cores: new Map(), full: new Map() };
}

export function normalizeAsOf(store: FeatureStore, req: number | null | undefined): number {
  if (req == null || req >= store.end) return store.end;
  const w = Math.max(0, Math.floor((req - store.start) / store.windowMs));
  return store.start + w * store.windowMs;
}

function countUpTo(events: LogEvent[], t: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].timestamp <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
export const eventsUpTo = (ctx: PipelineContext, t: number) => ctx.input.events.slice(0, countUpTo(ctx.input.events, t));

function runAgent<T>(agent: AgentName, fn: () => T, describe: (r: T) => Partial<AgentExecution>, base: Pick<AgentExecution, "algorithms" | "tools" | "inputLabel" | "inputCount">, upstreamFailed: boolean): { result: T | null; exec: AgentExecution } {
  const exec: AgentExecution = {
    id: `agent-${shortHash(agent)}`, agent, status: "pending", startedAt: Date.now(), durationMs: 0, outputCount: 0, outputLabel: "", summary: "", evidencePassed: 0, warnings: [], retries: 0, ...base,
  };
  if (upstreamFailed) {
    exec.status = "skipped";
    exec.summary = "Skipped because an upstream agent failed; partial results returned.";
    return { result: null, exec };
  }
  const t0 = performance.now();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      exec.status = "running";
      const r = fn();
      exec.status = "completed";
      Object.assign(exec, describe(r));
      exec.retries = attempt;
      exec.durationMs = round(performance.now() - t0, 1);
      return { result: r, exec };
    } catch (e) {
      exec.retries = attempt;
      exec.error = (e as Error).message;
    }
  }
  exec.status = "failed";
  exec.summary = "Agent failed after 1 retry; downstream agents were skipped.";
  exec.durationMs = round(performance.now() - t0, 1);
  return { result: null, exec };
}

function computeCore(ctx: PipelineContext, eff: number, horizon: number, needEvidence = true): Core {
  const key = `${eff}|${horizon}`;
  const hit = ctx.cores.get(key);
  if (hit && (!needEvidence || hit.hasEvidence)) return hit;
  const { store, det, config, input } = ctx;
  const availW = availableWindows(store, eff);
  const agents: AgentExecution[] = [];
  const failed: string[] = [];
  const nEvents = countUpTo(input.events, eff);

  const a1Start = Date.now();
  const a1 = runAgent("Log Intelligence Agent", () => anomaliesAsOf(store, det, config, eff, { skipEvidence: !needEvidence }), (r) => {
    const msgOut: AgentMessage[] = [{
      from: "Log Intelligence Agent",
      to: "Correlation & Root Cause Agent",
      kind: "evidence_handoff",
      itemCount: r.anomalies.length,
      summary: `Handed off ${r.anomalies.length} anomaly episode(s) and ${Object.keys(r.evidence).length} evidence artifact(s).`,
    }];
    const spans: AgentTraceSpan[] = [
      { span: "features.windows", startedAtMs: a1Start, durationMs: round(ctx.buildMs.features, 1), detail: `${availW} windows across ${store.services.length} services` },
      { span: "ml.isolation_forest", startedAtMs: a1Start, durationMs: round(det.ml.buildMs, 1), detail: `${det.ml.baselineSamples} baseline vectors, thr=${det.ml.threshold}` },
      { span: "detect.episode_grouping", startedAtMs: Date.now(), durationMs: 1, detail: `${r.anomalies.length} episodes (${r.benign.length} benign)` },
    ];
    return {
      outputCount: r.anomalies.length, outputLabel: "anomalies",
      summary: `Analysed ${availW} completed ${config.windowMinutes}-min windows across ${store.services.length} services; ${r.anomalies.filter((a) => a.severity !== "info").length} actionable anomaly episode(s), ${r.anomalies.filter((a) => a.severity === "info").length} informational, ${r.benign.length} benign surge(s) explained. Ingest/feature/baseline/ML build: ${round(ctx.buildMs.features + ctx.buildMs.detect, 0)} ms.`,
      evidencePassed: Object.keys(r.evidence).length,
      warnings: [
        ...(det.skipped.length ? [`${det.skipped.length} service/metric baseline(s) skipped: insufficient baseline data.`] : []),
        ...(det.ml.driftServices.length ? [`Concept drift observed on: ${det.ml.driftServices.slice(0, 4).join(", ")}.`] : []),
      ],
      traceSpans: spans,
      messagesOut: msgOut,
    };
  }, { algorithms: ["Template masking & novelty", "Median/MAD robust z-score", "Load-normalised OLS residuals", "Isolation Forest (multivariate)", "Seasonal & EWMA drift tracking"], tools: ["feature_store.windows", "baseline.fit", "isolation_forest.score", "detector.flag"], inputLabel: "log events", inputCount: nEvents }, false);
  agents.push(a1.exec);
  if (!a1.result) failed.push(a1.exec.agent);
  const an = a1.result ?? { anomalies: [], evidence: {}, benign: [] };

  const a2 = runAgent("Correlation & Root Cause Agent", () => correlate(store, an.anomalies, config, eff), (r) => ({
    outputCount: r.incidents.length, outputLabel: "incident candidates",
    summary: `Grouped ${an.anomalies.filter((a) => a.severity !== "info").length} anomalies into ${r.incidents.length} incident candidate(s); ${r.incidents.reduce((a, i) => a + i.hypotheses.length, 0)} hypotheses ranked; topology merged from ${r.edges.filter((e) => e.source !== "configured").length} observed + ${r.edges.filter((e) => e.source !== "inferred").length} configured edges.`,
    evidencePassed: Object.keys(r.evidence).length,
    traceSpans: [
      { span: "topology.merge", startedAtMs: Date.now(), durationMs: 0.5, detail: `${r.edges.length} edges` },
      { span: "correlate.cluster_rank", startedAtMs: Date.now(), durationMs: 1, detail: `${r.incidents.length} clusters` },
    ],
    messagesOut: [{
      from: "Correlation & Root Cause Agent",
      to: "Predictive Risk Agent",
      kind: "hypothesis_context",
      itemCount: r.incidents.length,
      summary: `Passed ${r.incidents.length} incident cluster(s) with ranked hypotheses and blast-radius edges.`,
    }],
  }), { algorithms: ["Union-find temporal/dependency clustering", "Weighted hypothesis ranking", "Trace-origin voting", "Dependency propagation path"], tools: ["topology.merge", "trace.origin", "graph.build"], inputLabel: "anomalies", inputCount: an.anomalies.length }, failed.length > 0);
  agents.push(a2.exec);
  if (!a2.result) failed.push(a2.exec.agent);
  const corr = a2.result ?? { incidents: [] as Incident[], evidence: {}, edges: [] as TopologyEdge[] };

  const failureModel = getTrainedFailureModel(input.dataset.id, config);
  const a3 = runAgent("Predictive Risk Agent", () => predict(store, det, an.anomalies, corr.incidents, config, eff, horizon, failureModel), (r) => ({
    outputCount: r.predictions.length, outputLabel: "forecasts",
    summary: `Scored ${r.risks.size} services (0-100 heuristic + calibrated Logistic/Platt failure probabilities); ${r.predictions.filter((p) => p.status === "forecast").length} threshold forecast(s), ${r.predictions.filter((p) => p.status === "insufficient_data" || p.status === "unstable_trend").length} suppressed for insufficient/unstable data. Horizon ${horizon} min.`,
    evidencePassed: Object.keys(r.evidence).length,
    traceSpans: [
      { span: "risk.heuristic_and_ml_prob", startedAtMs: Date.now(), durationMs: 1, detail: `${r.risks.size} services scored (${failureModel.version})` },
      { span: "forecast.theil_sen_conformal", startedAtMs: Date.now(), durationMs: 1, detail: `${r.predictions.length} forecasts evaluated` },
    ],
    messagesOut: [{
      from: "Predictive Risk Agent",
      to: "Remediation & Prevention Agent",
      kind: "risk_signal",
      itemCount: r.predictions.length,
      summary: `Sent ${r.predictions.length} forecasts and calibrated probabilities for remediation prioritization.`,
    }],
  }), { algorithms: ["Weighted explainable risk score (0-100)", "Calibrated Logistic + Platt failure probability", "Theil-Sen trend + conformal residual band", "Rule-based failure-signature similarity"], tools: ["risk.score", "ml_prob.predict", "forecast.threshold"], inputLabel: "anomalies + incidents", inputCount: an.anomalies.length + corr.incidents.length }, failed.length > 0);
  agents.push(a3.exec);
  if (!a3.result) failed.push(a3.exec.agent);
  const pr = a3.result ?? { risks: new Map<string, ServiceRisk>(), predictions: [], evidence: {}, lastData: new Map<string, number | null>() };

  const core: Core = {
    eff, anomalies: an.anomalies, evidence: { ...an.evidence, ...corr.evidence, ...pr.evidence }, benign: an.benign, incidents: corr.incidents, edges: corr.edges,
    risks: pr.risks, predictions: pr.predictions, lastData: pr.lastData, agents, failed,
    runId: `run-${shortHash(`${input.dataset.id}|${ctx.hash}|${eff}|${horizon}|${Date.now()}`, 8)}`, createdAt: new Date().toISOString(),
    hasEvidence: needEvidence,
  };
  ctx.cores.set(key, core);
  if (ctx.cores.size > 600) ctx.cores.delete(ctx.cores.keys().next().value as string);
  return core;
}

const HEALTH_RANK: Record<HealthStatus, number> = { unknown: -1, healthy: 0, degraded: 1, at_risk: 2, critical: 3 };

export function analyzeAt(ctx: PipelineContext, asOfReq: number | null, horizonReq?: number): AnalysisResult {
  const { store, config, input } = ctx;
  const horizon = horizonReq ?? config.forecastHorizonMinutes;
  const eff = normalizeAsOf(store, asOfReq);
  const fkey = `${eff}|${horizon}`;
  const cached = ctx.full.get(fkey);
  if (cached) return cached;
  const core = computeCore(ctx, eff, horizon);
  const availW = availableWindows(store, eff);
  const baselineWindows = Math.floor((store.baselineEndMs - store.start) / store.windowMs);
  const baselineReady = availW > baselineWindows && baselineWindows >= config.minBaselineWindows;

  // Agent 4 - remediation (+ evidence graphs + historical similarity)
  const HISTORICAL_LIBRARY: { id: string; dataset: string; title: string; rootCause: string; cats: string[] }[] = [
    { id: "HIST-MEM-01", dataset: "demo-memory-leak", title: "Memory leak / heap exhaustion — Payment Service", rootCause: "memory_leak", cats: ["memory_growth", "latency_degradation", "dependency_failure"] },
    { id: "HIST-DB-02", dataset: "demo-db-pool", title: "Connection pool exhaustion — PostgreSQL", rootCause: "connection_pool_exhaustion", cats: ["resource_saturation", "latency_degradation", "error_burst"] },
    { id: "HIST-CAS-03", dataset: "demo-cascade", title: "Cascading dependency failure — Inventory Service", rootCause: "cascading_failure", cats: ["latency_degradation", "error_burst", "retry_storm", "queue_accumulation"] },
    { id: "HIST-DSK-04", dataset: "demo-disk", title: "Disk exhaustion — PostgreSQL", rootCause: "disk_exhaustion", cats: ["resource_saturation", "latency_degradation", "error_burst"] },
    { id: "HIST-DEP-05", dataset: "demo-deploy-regression", title: "Deployment regression — Order Service", rootCause: "deployment_regression", cats: ["novel_error_pattern", "latency_degradation", "error_burst"] },
    { id: "HIST-QUE-06", dataset: "demo-queue-backlog", title: "Queue backlog — Message Queue", rootCause: "queue_backlog", cats: ["queue_accumulation", "resource_saturation", "latency_degradation"] },
    { id: "HIST-AUT-07", dataset: "demo-auth-degradation", title: "Authentication dependency degradation", rootCause: "dependency_degradation", cats: ["latency_degradation", "resource_saturation", "error_burst"] },
  ];

  const failed = [...core.failed];
  const a4 = runAgent("Remediation & Prevention Agent", () => {
    const recs: Recommendation[] = [];
    for (const inc of core.incidents) {
      const rs = recommend(inc, core.anomalies, config);
      inc.recommendationIds = rs.map((r) => r.id);
      recs.push(...rs);
      // Historical incident similarity (excluding current dataset to prevent trivial self-match)
      const incCats = new Set(core.anomalies.filter((a) => inc.anomalyIds.includes(a.id)).map((a) => a.category));
      inc.similarIncidents = HISTORICAL_LIBRARY.filter((h) => h.dataset !== input.dataset.id)
        .map((h) => {
          const inter = h.cats.filter((c) => incCats.has(c as Anomaly["category"])).length;
          const union = new Set([...h.cats, ...incCats]).size;
          const typeBonus = inc.hypotheses[0]?.type === h.rootCause ? 0.25 : 0;
          const sim = round(Math.min(0.99, (union ? inter / union : 0) * 0.75 + typeBonus), 2);
          return { id: h.id, title: h.title, dataset: h.dataset, similarity: sim, rootCause: h.rootCause };
        })
        .filter((x) => x.similarity >= 0.3)
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, 3);
    }
    for (const inc of core.incidents) inc.graph = buildEvidenceGraph(inc, core.anomalies, recs, core.edges, config, store, eff);
    return recs;
  }, (r) => ({
    outputCount: r.length, outputLabel: "recommendations",
    summary: `Generated ${r.length} advisory recommendation(s): ${r.filter((x) => x.riskLevel === "investigation").length} investigation, ${r.filter((x) => x.riskLevel === "low_risk_change").length} low-risk change, ${r.filter((x) => x.requiresApproval).length} requiring explicit human approval. No action is executed automatically.`,
    evidencePassed: new Set(r.flatMap((x) => x.evidenceIds)).size,
    messagesOut: [{
      from: "Remediation & Prevention Agent",
      to: "Incident Advisor Agent",
      kind: "remediation_plan",
      itemCount: r.length,
      summary: `Indexed ${r.length} advisory remediation recommendations and ${core.incidents.length} evidence graphs.`,
    }],
  }), { algorithms: ["Playbook selection by hypothesis type", "Contextual rationale from measured values", "Safety classification & approval gating", "Historical incident signature similarity"], tools: ["playbook.select", "similarity.match", "graph.build"], inputLabel: "incidents", inputCount: core.incidents.length }, failed.length > 0);
  if (!a4.result) failed.push(a4.exec.agent);
  const recs = a4.result ?? [];

  const evidenceCount = Object.keys(core.evidence).length;
  const llmCfg = getLlmConfig();
  const a5: AgentExecution = {
    id: `agent-${shortHash("advisor")}`, agent: "Incident Advisor Agent", status: failed.length ? "partial" : "completed", startedAt: Date.now(), durationMs: 0, inputCount: core.incidents.length + core.anomalies.length, inputLabel: "incidents + anomalies",
    outputCount: evidenceCount, outputLabel: "retrievable evidence items",
    algorithms: ["BM25 evidence retrieval", "Intent classification & follow-up resolution", llmCfg.enabled ? `Optional LLM synthesis (${llmCfg.provider}:${llmCfg.model})` : "Template-grounded deterministic answers"],
    tools: ["advisor.retrieve", "advisor.query", ...(llmCfg.enabled ? [`llm.${llmCfg.provider}`] : [])],
    evidencePassed: evidenceCount, retries: 0,
    warnings: llmCfg.enabled ? [`LLM-assisted mode active (${llmCfg.provider}: ${llmCfg.model}); untrusted telemetry is redacted and isolated.`] : ["Deterministic engine – no external LLM is connected."],
    summary: `Advisor index ready: ${core.incidents.length} incident(s), ${core.anomalies.length} anomaly(ies), ${evidenceCount} evidence item(s). Mode: ${llmCfg.enabled ? `LLM-assisted (${llmCfg.provider})` : "deterministic offline"}.`,
  };
  const agents = [...core.agents.filter((a) => a.agent !== "Remediation & Prevention Agent"), a4.exec, a5];

  // Services
  const edges = core.edges;
  const nodeIds = new Set(store.services);
  for (const e of edges) if (store.services.includes(e.from) && config.services[e.to]) nodeIds.add(e.to);
  const pairs = edges.map((e) => ({ from: e.from, to: e.to }));
  const { dependsOn, dependents } = buildAdjacency(pairs);
  const active = core.anomalies.filter((a) => a.ongoing && a.severity !== "info");
  const services: ServiceHealth[] = [];
  for (const id of [...nodeIds].sort()) {
    const sc = serviceConfig(config, id);
    const feats = store.perService.get(id);
    const risk = core.risks.get(id) ?? { service: id, score: 0, riskClass: "low" as const, factors: [], evidenceStrength: 0, failureProbability: null, dataSufficiency: "insufficient" as const, notes: ["No telemetry for this service in the dataset."] };
    let lastW = -1;
    if (feats) for (let w = availW - 1; w >= 0; w--) if (feats[w].total > 0) { lastW = w; break; }
    const lf = lastW >= 0 && feats ? feats[lastW] : null;
    const last = (k: "error_rate" | "response_time" | "cpu_usage" | "memory_usage" | "disk_usage" | "queue_depth" | "connection_pool_usage" | "request_rate") => {
      if (!feats) return null;
      for (let w = availW - 1; w >= Math.max(0, availW - 3); w--) if (feats[w].metrics[k]) return feats[w].metrics[k]!.mean;
      return null;
    };
    const err = last("error_rate");
    const rt = last("response_time");
    const mine = active.filter((a) => a.service === id);
    let status: HealthStatus;
    if (!feats || risk.dataSufficiency === "insufficient" || !lf || (availW - 1 - lastW) > 3) status = "unknown";
    else if (risk.riskClass === "critical" || mine.some((a) => a.severity === "critical")) status = "critical";
    else if (risk.riskClass === "high") status = "at_risk";
    else if (risk.riskClass === "moderate" || mine.some((a) => a.severity === "medium" || a.severity === "high") || (err != null && err > sc.sloErrorRate) || (rt != null && rt > sc.sloLatencyMs)) status = "degraded";
    else status = "healthy";
    const lastAbn = core.anomalies.filter((a) => a.service === id && a.severity !== "info").reduce<number | null>((m, a) => (m == null || a.endMs > m ? a.endMs : m), null);
    // Multi-window SLO & error budget burn-rate intelligence
    let avail: number | null = null;
    let burn: number | null = null;
    let fastBurn5m: number | null = null;
    let slowBurn1h: number | null = null;
    let budgetRemainingPct: number | null = null;
    if (feats) {
      const errs = feats.slice(baselineWindows, availW).map((f) => f.metrics.error_rate?.mean).filter((x): x is number => x != null);
      if (errs.length) {
        const meanErr = errs.reduce((a, b) => a + b, 0) / errs.length;
        avail = round(100 * (1 - meanErr), 3);
        const budgetAllowed = Math.max(1e-5, 1 - sc.sloAvailability / 100);
        budgetRemainingPct = round(clamp(1 - meanErr / budgetAllowed, 0, 1) * 100, 1);
      }
      const w5m = feats.slice(Math.max(0, availW - 1), availW).map((f) => f.metrics.error_rate?.mean).filter((x): x is number => x != null);
      if (w5m.length) fastBurn5m = round(w5m[w5m.length - 1] / sc.sloErrorRate, 2);
      const w1h = feats.slice(Math.max(0, availW - 12), availW).map((f) => f.metrics.error_rate?.mean).filter((x): x is number => x != null);
      if (w1h.length) slowBurn1h = round(w1h.reduce((a, b) => a + b, 0) / w1h.length / sc.sloErrorRate, 2);
      const recent = feats.slice(Math.max(0, availW - 6), availW).map((f) => f.metrics.error_rate?.mean).filter((x): x is number => x != null);
      if (recent.length) burn = round(recent.reduce((a, b) => a + b, 0) / recent.length / sc.sloErrorRate, 2);
    }
    const burnAlert: ServiceHealth["slo"]["burnAlert"] =
      fastBurn5m != null && slowBurn1h != null && fastBurn5m >= 6 && slowBurn1h >= 2
        ? "fast_burn"
        : slowBurn1h != null && slowBurn1h >= 1.5
          ? "slow_burn"
          : "none";
    const depSet = transitive(id, dependents);
    const workflowsAffected = WORKFLOWS.filter((w) => w.services.includes(id) || w.services.some((s) => depSet.has(s))).map((w) => w.name);
    const tierWeight = TIER_WEIGHT[sc.tier];
    const impactScore = round(clamp(tierWeight * 60 + Math.min(40, depSet.size * 5) + workflowsAffected.length * 4, 0, 100), 1);

    services.push({
      service: id, label: serviceLabel(config, id), tier: sc.tier, status, risk, errorRate: err, latencyMs: rt, cpu: last("cpu_usage"), memory: last("memory_usage"), disk: last("disk_usage"),
      queueDepth: last("queue_depth"), poolUsage: last("connection_pool_usage"), requestRate: last("request_rate"), activeAnomalies: mine.length,
      incidentIds: core.incidents.filter((i) => i.affectedServices.includes(id)).map((i) => i.id), upstream: [...(dependsOn.get(id) ?? [])].sort(), downstream: [...(dependents.get(id) ?? [])].sort(),
      lastAbnormalMs: lastAbn, lastDataMs: lf ? lf.endMs : null, freshnessMin: lf ? round((eff - lf.endMs) / 60000, 1) : null,
      slo: {
        latencyOk: rt == null ? null : rt <= sc.sloLatencyMs,
        errorOk: err == null ? null : err <= sc.sloErrorRate,
        errorBudgetBurn: burn,
        fastBurnRate5m: fastBurn5m,
        slowBurnRate1h: slowBurn1h,
        burnAlert,
        errorBudgetRemainingPct: budgetRemainingPct,
        availability: avail,
        availabilityTarget: sc.sloAvailability,
      },
      businessImpact: {
        tierWeight,
        dependentCount: depSet.size,
        impactScore,
        workflowsAffected,
      },
    });
  }

  // Risk timeline (each point uses only data available at that step)
  const riskTimeline: AnalysisResult["riskTimeline"] = [];
  for (let k = 1; k <= availW; k++) {
    const t = k >= store.nWindows ? store.end : store.start + k * store.windowMs;
    if (k <= baselineWindows) {
      riskTimeline.push({ ts: t, system: 0, perService: {}, incidents: 0 });
      continue;
    }
    const c = computeCore(ctx, t, horizon, false);
    const per: Record<string, number> = {};
    c.risks.forEach((r, s) => (per[s] = r.score));
    riskTimeline.push({ ts: t, system: Math.max(0, ...Object.values(per)), perService: per, incidents: c.incidents.filter((i) => i.riskScore >= config.warningRiskThreshold).length });
  }

  // Activity feed
  const activity: ActivityEntry[] = [];
  for (const d of store.deployments) if (d.timestamp <= eff) activity.push({ ts: d.timestamp, kind: "deployment", service: d.service_name, title: d.message.slice(0, 120), refId: d.event_id });
  for (const r of store.restarts) if (r.timestamp <= eff) activity.push({ ts: r.timestamp, kind: "restart", service: r.service_name, title: r.message.slice(0, 120), refId: r.event_id });
  for (const a of core.anomalies) {
    if (a.severity === "info") continue;
    activity.push({ ts: a.confirmedAtMs, kind: a.category === "error_burst" ? "error_burst" : "anomaly", service: a.service, title: a.explanation, severity: a.severity, refId: a.id });
    if (!a.ongoing) activity.push({ ts: a.endMs, kind: "recovery", service: a.service, title: `${a.metric.replace(/_/g, " ")} returned to normal on ${a.service}`, refId: a.id });
  }
  const seenEsc = new Set<string>();
  for (let i = 0; i < riskTimeline.length; i++) {
    for (const [s, v] of Object.entries(riskTimeline[i].perService)) {
      if (v >= config.warningRiskThreshold && !seenEsc.has(s)) {
        seenEsc.add(s);
        activity.push({ ts: riskTimeline[i].ts, kind: "risk_escalation", service: s, title: `Risk score for ${s} reached ${v} (${riskClassOf(v, config)})` });
      }
    }
  }
  for (const p of core.predictions) if (p.status === "forecast" && p.withinHorizon) activity.push({ ts: eff, kind: "prediction", service: p.service, title: `${p.category} forecast for ${p.service}: ${p.uncertainty.split(". ")[0]}`, refId: p.id });
  activity.sort((a, b) => a.ts - b.ts);

  // System summary
  const known = services.filter((s) => s.status !== "unknown");
  const worst = known.reduce<HealthStatus>((m, s) => (HEALTH_RANK[s.status] > HEALTH_RANK[m] ? s.status : m), "healthy");
  const sysRisk = Math.max(0, ...services.map((s) => s.risk.score));
  const warnings = [...input.report.warnings];
  if (!baselineReady) warnings.push(`Baseline period (${config.baselineMinutes} min) not complete at this analysis time; anomaly detection and risk scoring are warming up.`);
  if (store.baselineShortened) warnings.push("Baseline was shortened because the dataset is short.");
  for (const s of services.filter((x) => x.status === "unknown" && baselineReady)) warnings.push(`${s.label}: no usable telemetry, health unknown (not assumed healthy).`);
  if (failed.length) warnings.push(`Partial run: ${failed.join(", ")} failed.`);

  incidentsSort(core.incidents);
  const result: AnalysisResult = {
    run: {
      runId: core.runId, datasetId: input.dataset.id, configVersion: config.version, configHash: ctx.hash, analyzedAt: core.createdAt, asOfMs: eff, status: failed.length ? "partial" : "completed", algorithmVersion: ALGORITHM_VERSION,
      inputSummary: `${countUpTo(input.events, eff).toLocaleString("en-US")} events, ${store.services.length} services, ${availW} complete ${config.windowMinutes}-min windows${input.dataset.synthetic ? " (SYNTHETIC data)" : ""}`,
      outputSummary: `${core.anomalies.length} anomalies, ${core.incidents.length} incident candidates, ${core.predictions.length} forecasts, ${recs.length} recommendations`,
      warnings: warnings.slice(0, 8),
      limitations: ["Risk scores are heuristic and not calibrated probabilities.", "Baselines assume the leading baseline period is representative of normal operation.", "Root-cause output is a ranked hypothesis, not proof of causation.", "Single-dataset evaluation; results may not generalise."],
    },
    dataset: input.dataset, rangeStart: store.start, rangeEnd: store.end, asOfMs: eff, baselineEndMs: store.baselineEndMs, baselineReady, services, anomalies: core.anomalies, incidents: core.incidents,
    predictions: core.predictions, recommendations: recs, evidence: core.evidence,
    topology: { nodes: services.map((s) => ({ id: s.service, label: s.label, tier: s.tier })), edges: edges.filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to)) },
    riskTimeline, activity, benign: core.benign, agents,
    system: { health: known.length ? worst : "unknown", riskScore: round(sysRisk, 1), riskClass: riskClassOf(sysRisk, config), servicesAtRisk: services.filter((s) => s.status === "at_risk" || s.status === "critical").length, activeIncidents: core.incidents.filter((i) => i.active).length, criticalAnomalies: core.anomalies.filter((a) => a.severity === "critical" && a.ongoing).length, coverage: nodeIds.size ? round(known.length / nodeIds.size, 2) : 0, thresholds: { ...config.riskThresholds } },
    warnings,
  };
  void clamp;
  ctx.full.set(fkey, result);
  if (ctx.full.size > 40) ctx.full.delete(ctx.full.keys().next().value as string);
  return result;
}

function incidentsSort(incs: Incident[]) {
  incs.sort((a, b) => b.businessPriority - a.businessPriority || a.firstObservedMs - b.firstObservedMs);
}

export function coreAt(ctx: PipelineContext, eff: number, horizon?: number) {
  return computeCore(ctx, normalizeAsOf(ctx.store, eff), horizon ?? ctx.config.forecastHorizonMinutes);
}
