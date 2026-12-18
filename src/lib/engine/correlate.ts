/**
 * Correlation & Root Cause Agent.
 * Groups anomalies into incident candidates (time proximity + dependency relatedness),
 * ranks root-cause hypotheses with transparent weighted factors, estimates blast radius,
 * and builds an evidence graph. Output is hypotheses - never definitive causation.
 */
import type {
  Anomaly, AnalysisConfig, BlastRadius, Evidence, EvidenceGraph, GraphEdge, GraphNode, HypothesisFactor, HypothesisType, Incident, Recommendation,
  RootCauseHypothesis, TimelineEntry, TopologyEdge, AnomalySeverity,
} from "./types";
import type { FeatureStore } from "./features";
import { availableWindows } from "./features";
import { SEV_RANK } from "./detect";
import { buildAdjacency, serviceConfig, serviceLabel, TIER_WEIGHT, transitive, WORKFLOWS } from "./topology";
import { clamp, round, shortHash } from "./util";

export function mergeTopology(config: AnalysisConfig, store: FeatureStore): TopologyEdge[] {
  const out = new Map<string, TopologyEdge>();
  for (const d of config.dependencies) out.set(`${d.from}->${d.to}`, { from: d.from, to: d.to, source: "configured" });
  for (const [k, n] of store.observedDeps) {
    const [from, to] = k.split("->");
    const ex = out.get(k);
    if (ex) {
      ex.source = "both";
      ex.support = n;
    } else if (n >= 3) out.set(k, { from, to, source: "inferred", support: n });
  }
  return [...out.values()];
}

const OWN_CAUSE_CATS = new Set(["memory_growth", "resource_saturation", "queue_accumulation", "service_instability", "novel_error_pattern"]);
const IMPACT_CATS = new Set(["error_burst", "throughput_collapse", "service_instability", "dependency_failure"]);
const TYPE_LABEL: Record<HypothesisType, string> = {
  memory_leak: "Memory leak / heap exhaustion",
  connection_pool_exhaustion: "Connection pool exhaustion",
  cascading_failure: "Cascading dependency failure",
  disk_exhaustion: "Disk exhaustion",
  deployment_regression: "Deployment regression",
  queue_backlog: "Queue backlog / consumer shortfall",
  dependency_degradation: "Shared dependency degradation",
  unknown: "Unclassified abnormal behaviour",
};
export const hypothesisTypeLabel = (t: HypothesisType) => TYPE_LABEL[t];

function classifyType(service: string, mine: Anomaly[], all: Anomaly[], depsAffected: number, deployNear: boolean, totalDependents: number): HypothesisType {
  const has = (m: string) => mine.some((a) => a.metric === m);
  if (has("memory_usage") || has("gc_pause_ms")) return "memory_leak";
  if (has("connection_pool_usage")) return "connection_pool_exhaustion";
  if (has("disk_usage")) return "disk_exhaustion";
  if (has("queue_depth")) return "queue_backlog";
  if (mine.some((a) => a.category === "novel_error_pattern") && deployNear) return "deployment_regression";
  const crossSymptoms = all.some((a) => a.category === "retry_storm" || a.category === "queue_accumulation" || a.category === "dependency_failure");
  if (mine.some((a) => a.category === "error_burst" || a.category === "novel_error_pattern" || a.category === "latency_degradation") && crossSymptoms && depsAffected >= 1) return "cascading_failure";
  if (depsAffected >= 2 || (totalDependents >= 3 && mine.some((a) => a.category === "latency_degradation" || a.category === "error_burst" || a.category === "resource_saturation"))) return "dependency_degradation";
  if (mine.some((a) => a.category === "novel_error_pattern") && deployNear) return "deployment_regression";
  return "unknown";
}

class UF {
  p: number[];
  constructor(n: number) {
    this.p = Array.from({ length: n }, (_, i) => i);
  }
  find(x: number): number {
    while (this.p[x] !== x) {
      this.p[x] = this.p[this.p[x]];
      x = this.p[x];
    }
    return x;
  }
  union(a: number, b: number) {
    this.p[this.find(a)] = this.find(b);
  }
}

export interface CorrelationOutput {
  incidents: Incident[];
  evidence: Record<string, Evidence>;
  edges: TopologyEdge[];
}

function twoHopReachable(edges: { from: string; to: string }[]): Map<string, Set<string>> {
  const nb = new Map<string, Set<string>>();
  for (const e of edges) {
    if (!nb.has(e.from)) nb.set(e.from, new Set());
    if (!nb.has(e.to)) nb.set(e.to, new Set());
    nb.get(e.from)!.add(e.to);
    nb.get(e.to)!.add(e.from);
  }
  const reach = new Map<string, Set<string>>();
  for (const [node, direct] of nb) {
    const s = new Set<string>([node, ...direct]);
    for (const d of direct) {
      for (const d2 of nb.get(d) ?? []) s.add(d2);
    }
    reach.set(node, s);
  }
  return reach;
}

export function correlate(store: FeatureStore, anomalies: Anomaly[], config: AnalysisConfig, asOf: number): CorrelationOutput {
  const edges = mergeTopology(config, store);
  const pairs = edges.map((e) => ({ from: e.from, to: e.to }));
  const { dependsOn, dependents } = buildAdjacency(pairs);
  const transDeps = new Map<string, Set<string>>();
  const getTrans = (svc: string) => {
    let s = transDeps.get(svc);
    if (!s) {
      s = transitive(svc, dependents);
      transDeps.set(svc, s);
    }
    return s;
  };
  const twoHop = twoHopReachable(pairs);
  const evidence: Record<string, Evidence> = {};
  const cand = anomalies.filter((a) => a.severity !== "info");
  const gap = config.correlationGapMinutes * 60000;
  const uf = new UF(cand.length);
  for (let i = 0; i < cand.length; i++) {
    const a = cand[i];
    const rSet = twoHop.get(a.service);
    for (let j = i + 1; j < cand.length; j++) {
      const b = cand[j];
      const timeGap = Math.max(0, Math.max(a.startMs, b.startMs) - Math.min(a.endMs, b.endMs));
      if (a.service === b.service ? timeGap <= gap * 2 : timeGap <= gap && rSet?.has(b.service)) uf.union(i, j);
    }
  }
  const clusters = new Map<number, Anomaly[]>();
  cand.forEach((a, i) => {
    const r = uf.find(i);
    clusters.set(r, [...(clusters.get(r) ?? []), a]);
  });

  const availW = availableWindows(store, asOf);
  const incidents: Incident[] = [];
  for (const group of clusters.values()) {
    group.sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
    const start = group[0].startMs;
    const incId = `INC-${shortHash(group[0].id, 4).toUpperCase()}`;
    const affected = [...new Set(group.map((a) => a.service))];
    const incEnd = Math.max(...group.map((a) => a.endMs));
    const confirmedAt = Math.min(...group.map((a) => a.confirmedAtMs));
    const active = group.some((a) => a.ongoing);

    // Trace evidence within the incident window
    const tf = store.traceFailures.filter((t) => t.ts >= start && t.ts <= asOf && t.services.some((s) => affected.includes(s)));
    const votes = new Map<string, number>();
    tf.forEach((t) => votes.set(t.origin, (votes.get(t.origin) ?? 0) + 1));

    const onset = new Map<string, number>();
    for (const a of group) onset.set(a.service, Math.min(onset.get(a.service) ?? Infinity, a.startMs));
    const onsets = [...onset.values()];
    const spanMs = Math.max(...onsets) - Math.min(...onsets);

    const candidates = affected.map((svc) => {
      const mine = group.filter((a) => a.service === svc);
      const factors: HypothesisFactor[] = [];
      const temporal = spanMs === 0 ? 0.5 : 1 - (onset.get(svc)! - Math.min(...onsets)) / spanMs;
      const downstream = [...getTrans(svc)].filter((d) => affected.includes(d));
      const depPos = affected.length > 1 ? downstream.length / (affected.length - 1) : 0.5;
      const strength = Math.max(...mine.map((a) => SEV_RANK[a.severity])) / 4;
      const resource = mine.some((a) => OWN_CAUSE_CATS.has(a.category));
      const fails = store.eventIndex.size
        ? (store.byService.get(svc) ?? []).filter((e) => e.timestamp >= start && e.timestamp <= asOf && ["error", "timeout", "upstream_error"].includes(e.event_type))
        : [];
      const own = fails.filter((e) => e.event_type !== "upstream_error" && e.attributes.upstream === undefined).length;
      const ownShare = fails.length ? own / fails.length : 0;
      const ownCause = Math.max(resource ? 1 : 0, ownShare, 0.1);
      const traceShare = tf.length ? (votes.get(svc) ?? 0) / tf.length : 0;
      const firstOnset = onset.get(svc)!;
      const dep = store.deployments.find((d) => d.service_name === svc && d.timestamp <= Math.min(asOf, firstOnset + store.windowMs) && firstOnset - d.timestamp <= 60 * 60000);
      const depScore = dep ? (firstOnset - dep.timestamp <= 45 * 60000 ? 1 : 0.5) : 0;
      factors.push({ name: "Temporal precedence", weight: 20, value: temporal, note: `${svc} first deviated ${spanMs === 0 ? "at the same time as the other services" : temporal > 0.7 ? "earliest among affected services" : temporal > 0.3 ? "mid-sequence" : "after other services"}.` });
      factors.push({ name: "Dependency position", weight: 20, value: depPos, note: `${downstream.length} of ${Math.max(0, affected.length - 1)} other affected services depend on it (transitively).` });
      factors.push({ name: "Anomaly strength", weight: 15, value: strength, note: `Peak severity: ${mine.reduce((a, b) => (SEV_RANK[b.severity] > SEV_RANK[a.severity] ? b : a)).severity}.` });
      factors.push({ name: "Own-cause signals", weight: 20, value: ownCause, note: resource ? "Shows primary resource/instability/novel-error signals." : `${Math.round(ownShare * 100)}% of its failure events are first-party (not upstream-propagated).` });
      if (tf.length) factors.push({ name: "Trace origin", weight: 15, value: traceShare, note: `Deepest failing span in ${votes.get(svc) ?? 0} of ${tf.length} cross-service failing traces.` });
      factors.push({ name: "Recent deployment", weight: 10, value: depScore, note: dep ? `Deployment ${dep.deployment_version ?? ""} ${Math.round((firstOnset - dep.timestamp) / 60000)} min before first anomaly (temporal association only).` : "No deployment event shortly before the first anomaly." });
      const wsum = factors.reduce((a, f) => a + f.weight, 0);
      const score = round((factors.reduce((a, f) => a + f.weight * f.value, 0) / wsum) * 100, 1);
      return { svc, mine, factors, score, downstream, dep, ownShare, resource, temporal };
    });
    candidates.sort((a, b) => b.score - a.score || a.svc.localeCompare(b.svc));

    // Unobserved shared dependencies (no telemetry) may be hypotheses but are labelled unverifiable
    const unobserved: { svc: string; users: string[] }[] = [];
    for (const [d, users] of dependents) {
      if (store.byService.has(d)) continue;
      const u = [...users].filter((x) => affected.includes(x));
      if (u.length >= 2) unobserved.push({ svc: d, users: u });
    }

    const top = candidates[0];
    const topTrans = getTrans(top.svc);
    const hypotheses: RootCauseHypothesis[] = candidates.map((c, i) => {
      const type = classifyType(c.svc, c.mine, group, c.downstream.length, !!c.dep, getTrans(c.svc).size);
      const role: RootCauseHypothesis["role"] = i === 0 ? "root_cause_candidate" : topTrans.has(c.svc) && c.score < top.score * 0.85 ? "downstream_symptom" : c.score >= top.score * 0.75 && c.resource ? "contributing_factor" : "downstream_symptom";
      const supporting = c.mine.flatMap((a) => a.evidenceIds);
      const traceVotes = votes.get(c.svc) ?? 0;
      if (traceVotes > 0) {
        const trId = `ev-trace-${incId}-${c.svc}`;
        evidence[trId] = { id: trId, kind: "trace", title: `Trace-origin evidence · ${c.svc}`, service: c.svc, summary: `${c.svc} was the deepest own-failing service in ${traceVotes} of ${tf.length} failing cross-service traces.`, eventIds: tf.filter((t) => t.origin === c.svc).flatMap((t) => t.eventIds).slice(0, 10) };
        supporting.push(trId);
      }
      if (c.dep) {
        const dId = `ev-deploy-${incId}-${c.svc}`;
        evidence[dId] = { id: dId, kind: "deployment", title: `Deployment · ${c.svc} ${c.dep.deployment_version ?? ""}`, service: c.svc, summary: `${c.dep.message}. Temporal association only; causation not established.`, eventIds: [c.dep.event_id], window: { start: c.dep.timestamp, end: c.dep.timestamp } };
        supporting.push(dId);
      }
      const contradict: string[] = [];
      if (i > 0 && c.temporal < top.temporal) contradict.push(`${c.svc} deviated after ${top.svc}, which is inconsistent with it being the origin.`);
      if (c.temporal < 0.3 && i === 0) contradict.push("Another service deviated earlier; ranking relies on other factors.");
      if (!c.resource && c.ownShare < 0.3) contradict.push("Failures on this service are mostly propagated from dependencies.");
      if (c.dep) contradict.push("A deployment preceded the anomaly, but timing alone does not prove the release is the cause.");
      return {
        id: `hyp-${incId}-${c.svc}`, incidentId: incId, service: c.svc, type, title: `${TYPE_LABEL[type]} — ${serviceLabel(config, c.svc)}`, score: c.score, role,
        factors: c.factors, supportingEvidence: supporting, contradictingEvidence: contradict,
        explanation: `${serviceLabel(config, c.svc)} scores ${c.score}/100 as a root-cause hypothesis (evidence-weighted ranking, not a probability). ${c.factors.slice().sort((a, b) => b.weight * b.value - a.weight * a.value).slice(0, 2).map((f) => f.note).join(" ")}`,
      };
    });
    for (const u of unobserved) {
      hypotheses.push({
        id: `hyp-${incId}-${u.svc}`, incidentId: incId, service: u.svc, type: "dependency_degradation", title: `Unobserved shared dependency — ${u.svc}`, score: round(15 + 10 * u.users.length, 1), role: "contributing_factor",
        factors: [{ name: "Shared dependency without telemetry", weight: 100, value: clamp(u.users.length / affected.length), note: `${u.users.length} affected services depend on ${u.svc}, but the dataset contains no telemetry for it.` }],
        supportingEvidence: [], contradictingEvidence: ["No telemetry available: this hypothesis cannot be verified or refuted."],
        explanation: `${u.svc} is a configured dependency of ${u.users.join(", ")} but has no observations; it cannot be ruled in or out.`,
      });
    }
    hypotheses.sort((a, b) => b.score - a.score);

    const rootSvc = hypotheses[0].service;
    // Blast radius
    const potential = [...transitive(rootSvc, dependents)].filter((s) => !affected.includes(s));
    const workflows = WORKFLOWS.map((w) => ({
      name: w.name,
      status: (w.services.some((s) => affected.includes(s)) ? "observed_impact" : "potential_impact") as "observed_impact" | "potential_impact",
      services: w.services,
    })).filter((w) => w.status === "observed_impact" || w.services.some((s) => potential.includes(s) || s === rootSvc));
    const path = propagationPath(rootSvc, affected, dependents, dependsOn);
    const tier = serviceConfig(config, rootSvc).tier;
    const maxSev = Math.max(...group.map((a) => SEV_RANK[a.severity]));
    const brSeverity: BlastRadius["severity"] = maxSev >= 4 && (tier <= 1 || affected.length >= 4) ? "critical" : maxSev >= 3 && (affected.length >= 3 || tier <= 1) ? "high" : affected.length >= 2 || maxSev >= 3 ? "medium" : "low";
    const blast: BlastRadius = {
      directlyAffected: affected, potentiallyAffected: potential, workflows, propagationPath: path, severity: brSeverity,
      note: `Directly affected services show observed anomalies. Potentially affected services depend on ${rootSvc} but show no anomaly yet — hypothetical exposure, not an observed outage.`,
    };

    // Timeline
    const timeline: TimelineEntry[] = [];
    for (const a of group) {
      timeline.push({ ts: a.startMs, kind: "anomaly_started", service: a.service, title: `${a.category.replace(/_/g, " ")} began on ${a.service} (${a.metric.replace(/_/g, " ")})`, refId: a.id, severity: a.severity });
      timeline.push({ ts: a.confirmedAtMs, kind: "anomaly_confirmed", service: a.service, title: `Detected: ${a.explanation}`, refId: a.id, severity: a.severity });
    }
    for (const d of store.deployments) if (affected.includes(d.service_name) && d.timestamp >= start - 3600000 && d.timestamp <= asOf) timeline.push({ ts: d.timestamp, kind: "deployment", service: d.service_name, title: d.message, refId: d.event_id });
    for (const r of store.restarts) if (affected.includes(r.service_name) && r.timestamp >= start && r.timestamp <= asOf) timeline.push({ ts: r.timestamp, kind: "restart", service: r.service_name, title: r.message, refId: r.event_id });
    timeline.sort((a, b) => a.ts - b.ts);

    // Evidence strength (separate from risk)
    const second = hypotheses[1]?.score ?? 0;
    const margin = hypotheses[0].score > 0 ? clamp((hypotheses[0].score - second) / hypotheses[0].score) : 0;
    const kinds = new Set<string>();
    kinds.add("metrics");
    if (group.some((a) => a.evidenceIds.some((id) => id.endsWith("-logs")))) kinds.add("logs");
    if (tf.length) kinds.add("traces");
    if (hypotheses.some((h) => h.supportingEvidence.some((e) => e.startsWith("ev-deploy")))) kinds.add("deployment");
    const durationMin = (incEnd - start) / 60000;
    const idx = Math.round(100 * (0.35 * (hypotheses[0].score / 100) + 0.2 * margin + 0.25 * (kinds.size / 4) + 0.2 * clamp(durationMin / 30)));
    const notes = [`${kinds.size} independent evidence type(s): ${[...kinds].join(", ")}.`, `Top-hypothesis margin over runner-up: ${Math.round(margin * 100)}%.`];
    if (!tf.length) notes.push("No cross-service trace failures available to confirm propagation.");
    const label = idx >= 65 ? "strong" : idx >= 45 ? "moderate" : "weak";

    const limitations: string[] = [];
    const missing = [...dependsOn.get(rootSvc) ?? []].filter((d) => !store.byService.has(d));
    if (missing.length) limitations.push(`No telemetry for dependencies: ${missing.join(", ")}.`);
    if (!tf.length) limitations.push("Trace correlation unavailable or no failing cross-service traces.");
    if (availW < 20) limitations.push("Short observation history; baselines and trends are less reliable.");
    limitations.push("Ranking is heuristic (weighted evidence), not a trained causal model.");

    const sevMax = (Object.keys(SEV_RANK) as AnomalySeverity[]).find((s) => SEV_RANK[s] === maxSev) ?? "low";
    const impacted = group.some((a) => IMPACT_CATS.has(a.category) && SEV_RANK[a.severity] >= 2);
    const t0 = hypotheses[0];
    const first = group[0];
    incidents.push({
      id: incId, title: `${TYPE_LABEL[t0.type]} — ${serviceLabel(config, rootSvc)}`, phase: impacted ? "detected" : "emerging", severity: sevMax,
      riskScore: 0, riskClass: "low", evidenceStrength: { label, index: idx, notes }, affectedServices: affected, anomalyIds: group.map((a) => a.id),
      firstObservedMs: start, confirmedAtMs: confirmedAt, lastObservedMs: incEnd, active, predictedWindow: null, hypotheses, timeline, blastRadius: blast,
      alternatives: [
        ...hypotheses.slice(1, 4).map((h) => `${serviceLabel(config, h.service)} as origin (score ${h.score}) — ${h.role.replace(/_/g, " ")}.`),
        "Coincident but independent anomalies cannot be excluded without additional telemetry.",
      ],
      limitations, businessPriority: 0,
      summary: `${affected.length} service(s) show correlated abnormal behaviour starting with ${first.category.replace(/_/g, " ")} on ${first.service}. Leading hypothesis: ${t0.title} (evidence-weighted score ${t0.score}/100, evidence strength ${label}).`,
      recommendationIds: [], graph: { nodes: [], edges: [] },
    });
  }
  incidents.sort((a, b) => a.firstObservedMs - b.firstObservedMs);
  return { incidents, evidence, edges };
}

function propagationPath(root: string, affected: string[], dependents: Map<string, Set<string>>, dependsOn: Map<string, Set<string>>): string[] {
  // longest shortest-path from root outward through affected dependents
  let best: string[] = [root];
  const reach = [...transitive(root, dependents)].filter((s) => affected.includes(s));
  for (const target of reach) {
    const prev = new Map<string, string>();
    const q = [root];
    const seen = new Set([root]);
    while (q.length) {
      const c = q.shift()!;
      if (c === target) break;
      for (const n of dependents.get(c) ?? []) {
        if (!seen.has(n) && (affected.includes(n) || n === target)) {
          seen.add(n);
          prev.set(n, c);
          q.push(n);
        }
      }
    }
    if (!seen.has(target)) continue;
    const path = [target];
    while (path[0] !== root) path.unshift(prev.get(path[0])!);
    if (path.length > best.length) best = path;
  }
  void dependsOn;
  return best;
}

export function buildEvidenceGraph(inc: Incident, anomalies: Anomaly[], recs: Recommendation[], edges: TopologyEdge[], config: AnalysisConfig, store: FeatureStore, asOf = store.end): EvidenceGraph {
  const nodes = new Map<string, GraphNode>();
  const out: GraphEdge[] = [];
  const add = (n: GraphNode) => nodes.set(n.id, n);
  const link = (source: string, target: string, type: GraphEdge["type"], label?: string, extra: Partial<GraphEdge> = {}) => {
    if (!nodes.has(source) || !nodes.has(target)) return;
    const id = `${source}>${target}:${type}`;
    if (!out.some((e) => e.id === id)) out.push({ id, source, target, type, label, ...extra });
  };
  const own = anomalies.filter((a) => inc.anomalyIds.includes(a.id));
  const svcSet = new Set(inc.affectedServices);
  inc.blastRadius.potentiallyAffected.slice(0, 4).forEach((s) => svcSet.add(s));
  const rootSvc = inc.hypotheses[0].service;
  svcSet.add(rootSvc);
  for (const e of edges) if (inc.affectedServices.includes(e.from) && (inc.affectedServices.includes(e.to) || e.to === rootSvc || edges.filter((x) => x.to === e.to && inc.affectedServices.includes(x.from)).length >= 2)) svcSet.add(e.to);
  for (const s of svcSet) add({ id: `svc:${s}`, type: serviceConfig(config, s).tier === 0 ? "infrastructure" : "service", label: serviceLabel(config, s), service: s, detail: `Tier ${serviceConfig(config, s).tier}` });
  add({ id: `inc:${inc.id}`, type: "incident", label: inc.id, detail: inc.title, severity: inc.severity });
  const path = inc.blastRadius.propagationPath;
  for (const e of edges) {
    if (svcSet.has(e.from) && svcSet.has(e.to)) {
      const idx = path.indexOf(e.to);
      const onPath = idx >= 0 && path[idx + 1] === e.from;
      link(`svc:${e.from}`, `svc:${e.to}`, "depends_on", e.source === "inferred" ? "inferred" : undefined, { inferred: e.source === "inferred", onPath });
    }
  }
  const ranked = [...own].sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity] || a.startMs - b.startMs).slice(0, 14);
  for (const a of ranked) {
    add({ id: `an:${a.id}`, type: a.category === "novel_error_pattern" ? "log_event" : "metric_anomaly", label: `${a.metric.replace(/_/g, " ")}`, service: a.service, severity: a.severity, ts: a.startMs, refId: a.id, detail: a.explanation });
    link(`an:${a.id}`, `svc:${a.service}`, "correlates_with", "observed on");
  }
  // temporal precedence from root's earliest anomaly to earliest anomaly of other services
  const firstBySvc = new Map<string, Anomaly>();
  for (const a of ranked.slice().sort((x, y) => x.startMs - y.startMs)) if (!firstBySvc.has(a.service)) firstBySvc.set(a.service, a);
  const rootFirst = firstBySvc.get(rootSvc);
  if (rootFirst) for (const [s, a] of firstBySvc) if (s !== rootSvc && a.startMs >= rootFirst.startMs) link(`an:${rootFirst.id}`, `an:${a.id}`, "temporally_precedes", `+${Math.round((a.startMs - rootFirst.startMs) / 60000)} min`);
  // shared traces
  const tracePairs = new Map<string, number>();
  for (const t of store.traceFailures) if (t.ts >= inc.firstObservedMs && t.ts <= Math.min(asOf, inc.lastObservedMs + 600000)) for (const s of t.services) if (s !== t.origin && svcSet.has(s) && svcSet.has(t.origin)) tracePairs.set(`${t.origin}>${s}`, (tracePairs.get(`${t.origin}>${s}`) ?? 0) + 1);
  for (const [k, n] of tracePairs) {
    const [a, b] = k.split(">");
    link(`svc:${a}`, `svc:${b}`, "shares_trace", `${n} failing traces`);
  }
  // shared error signature: services reporting novel upstream-failure templates naming the root
  for (const a of ranked.filter((x) => x.category === "novel_error_pattern" && x.service !== rootSvc)) {
    const ra = ranked.find((x) => x.service === rootSvc && x.category === "novel_error_pattern");
    if (ra) link(`an:${ra.id}`, `an:${a.id}`, "shares_error_signature", "similar failure text");
  }
  inc.hypotheses.slice(0, 3).forEach((h, i) => {
    add({ id: `hyp:${h.id}`, type: "hypothesis", label: h.title, service: h.service, refId: h.id, detail: `score ${h.score}`, severity: i === 0 ? inc.severity : undefined });
    link(`hyp:${h.id}`, `inc:${inc.id}`, "supports", i === 0 ? "leading hypothesis" : "alternative");
    link(`hyp:${h.id}`, `svc:${h.service}`, "correlates_with", "implicates");
    for (const a of own.filter((x) => x.service === h.service).slice(0, 4)) link(`an:${a.id}`, `hyp:${h.id}`, "supports");
    if (i === 0) {
      for (const [s, a] of firstBySvc) if (s !== h.service && a.startMs < (firstBySvc.get(h.service)?.startMs ?? Infinity)) link(`an:${a.id}`, `hyp:${h.id}`, "contradicts", "earlier onset elsewhere");
      const potentials = inc.blastRadius.potentiallyAffected.filter((s) => svcSet.has(s));
      for (const p of potentials) link(`svc:${h.service}`, `svc:${p}`, "potentially_affects", "not yet observed");
    }
  });
  for (const [, d] of [...store.deployments.entries()].filter(([, d]) => inc.affectedServices.includes(d.service_name) && d.timestamp >= inc.firstObservedMs - 3600000 && d.timestamp <= Math.min(asOf, inc.lastObservedMs))) {
    add({ id: `dep:${d.event_id}`, type: "deployment", label: `Deploy ${d.deployment_version ?? ""}`.trim(), service: d.service_name, ts: d.timestamp, refId: d.event_id, detail: d.message });
    link(`dep:${d.event_id}`, `svc:${d.service_name}`, "correlates_with", "deployed to");
    const fa = firstBySvc.get(d.service_name);
    if (fa && fa.startMs >= d.timestamp - store.windowMs) link(`dep:${d.event_id}`, `an:${fa.id}`, "temporally_precedes", "precedes (association only)");
  }
  const top = inc.hypotheses[0];
  recs.filter((r) => r.incidentId === inc.id).slice(0, 4).forEach((r) => {
    add({ id: `rec:${r.id}`, type: "recommendation", label: r.action.slice(0, 48), refId: r.id, detail: r.rationale, service: r.service });
    link(`rec:${r.id}`, `hyp:${top.id}`, "recommended_for", r.priority);
  });
  return { nodes: [...nodes.values()], edges: out };
}
