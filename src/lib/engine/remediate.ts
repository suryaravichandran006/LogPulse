/**
 * Remediation & Prevention Agent.
 * Converts incident findings into safe, contextual, advisory recommendations.
 * Nothing here executes anything: investigation comes first; interventions require explicit human approval.
 */
import type { Anomaly, AnalysisConfig, Incident, Recommendation, HypothesisType } from "./types";
import { fmtMetric, METRIC_LABEL } from "./detect";
import { serviceLabel } from "./topology";

type Draft = Omit<Recommendation, "id" | "incidentId" | "service" | "evidenceIds"> & { evidenceFrom?: string[] };

export function recommend(inc: Incident, anomalies: Anomaly[], config: AnalysisConfig): Recommendation[] {
  const top = inc.hypotheses[0];
  const svc = top.service;
  const label = serviceLabel(config, svc);
  const mine = anomalies.filter((a) => a.service === svc && inc.anomalyIds.includes(a.id));
  const m = (key: string) => mine.find((a) => a.metric === key);
  const describe = (key: string) => {
    const a = m(key);
    return a ? `${METRIC_LABEL[key] ?? key} reached ${fmtMetric(key, a.observed)} vs baseline ${fmtMetric(key, a.expected)}` : "";
  };
  const downstream = inc.affectedServices.filter((s) => s !== svc);
  const lowPriority = inc.riskClass === "low";
  const p = (n: 1 | 2 | 3): Recommendation["priority"] => (lowPriority ? "P3" : (`P${n}` as Recommendation["priority"]));
  const eid = (key: string) => m(key)?.evidenceIds ?? [];
  const drafts: Draft[] = [];
  const type: HypothesisType = top.type;

  switch (type) {
    case "memory_leak":
      drafts.push(
        { action: `Capture a heap histogram / heap dump from one ${label} instance and analyse retained objects`, rationale: `${describe("memory_usage") || "Memory growth detected"}${m("gc_pause_ms") ? `; ${describe("gc_pause_ms")}` : ""}. A steady climb with GC pressure is consistent with a leak, which a heap profile can confirm or refute.`, priority: p(1), riskLevel: "investigation", expectedOutcome: "Identifies the dominant retained object graph and the allocating code path.", sideEffects: "Heap dumps can pause the process for seconds and consume disk; take it from a single instance that is drained from the load balancer.", prerequisites: "Profiler/diagnostic access to one instance; free disk for the dump.", owner: "Owning service team + SRE", verification: "Retained-size report names a growing allocation site.", rollback: "Not applicable (read-only diagnostics).", requiresApproval: false, evidenceFrom: eid("memory_usage") },
        { action: `If heap exhaustion is imminent, drain and restart ${label} instances one at a time after the dump is captured`, rationale: "A rolling restart can buy time but removes the evidence and does not fix a leak; it is an intervention with user-visible risk.", priority: p(2), riskLevel: "high_risk_intervention", expectedOutcome: "Heap resets; latency and timeouts recover temporarily.", sideEffects: "In-flight requests may fail; reduced capacity during the roll; leak resumes.", prerequisites: "Heap evidence captured; at least N-1 healthy instances; on-call approval.", owner: "On-call SRE", verification: "Memory returns to baseline and the growth slope restarts from the lower level.", rollback: "Restore previous replica count/instance pool; no data rollback needed.", requiresApproval: true, evidenceFrom: eid("memory_usage") },
        { action: `Review recent changes to ${label} (dependency upgrades, caching, request-scoped buffers)`, rationale: "Leaks commonly follow a code or library change; checking the change history narrows the search.", priority: p(2), riskLevel: "investigation", expectedOutcome: "Candidate change list correlated with the first memory deviation.", sideEffects: "None.", prerequisites: "Read access to deployment history.", owner: "Owning service team", verification: "A change is linked to the onset or ruled out.", rollback: "Not applicable.", requiresApproval: false },
        { action: `Add an alert on memory growth slope and GC pause time for ${label}`, rationale: "A slope-based alert would have flagged this before saturation.", priority: "P3", riskLevel: "low_risk_change", expectedOutcome: "Earlier warning for similar leaks.", sideEffects: "Possible alert noise until tuned.", prerequisites: "Alerting access.", owner: "SRE", verification: "Alert fires in a replay of this incident.", rollback: "Disable the rule.", requiresApproval: false },
      );
      break;
    case "connection_pool_exhaustion":
      drafts.push(
        { action: `Inspect active connections by client and long-running transactions on ${label}`, rationale: `${describe("connection_pool_usage") || "Connection pool saturation detected"}. Identifying which clients hold connections shows whether this is demand growth, a connection leak, or slow queries holding connections.`, priority: p(1), riskLevel: "investigation", expectedOutcome: "Attribution of connections to clients and queries.", sideEffects: "None (read-only catalog queries).", prerequisites: "Read-only DB diagnostics role.", owner: "DBA / SRE", verification: "Top connection holders identified.", rollback: "Not applicable.", requiresApproval: false, evidenceFrom: eid("connection_pool_usage") },
        { action: "Review slow queries and lock waits that coincide with pool growth", rationale: `${describe("response_time") || "Query latency rose alongside pool usage"}; slow statements hold connections longer and shrink effective pool capacity.`, priority: p(1), riskLevel: "investigation", expectedOutcome: "Short list of statements to optimise or index.", sideEffects: "None.", prerequisites: "pg_stat_statements or equivalent.", owner: "DBA + owning teams", verification: "Median/p95 query time returns toward baseline.", rollback: "Not applicable.", requiresApproval: false },
        { action: `Check client-side pool limits, timeouts and connection-leak patterns in ${downstream.slice(0, 3).join(", ") || "dependent services"}`, rationale: "Dependents are timing out; misconfigured pool sizes or leaked connections would amplify saturation.", priority: p(2), riskLevel: "low_risk_change", expectedOutcome: "Aligned pool sizing and bounded wait times.", sideEffects: "Changing pool sizes shifts load between clients.", prerequisites: "Config access for the affected services.", owner: "Owning service teams", verification: "Pool usage plateaus below 80% under the same load.", rollback: "Revert pool settings.", requiresApproval: false },
        { action: "Only after the above: evaluate a connection pooler or a higher max_connections", rationale: "Increasing capacity blindly can exhaust database memory and hide the real cause.", priority: p(3), riskLevel: "high_risk_intervention", expectedOutcome: "More headroom for legitimate demand.", sideEffects: "Higher memory use per backend; may mask leaks; requires restart for some settings.", prerequisites: "Memory headroom confirmed; change window; approval.", owner: "DBA", verification: "Connection wait times fall; no memory pressure.", rollback: "Restore previous setting (may need restart).", requiresApproval: true },
      );
      break;
    case "cascading_failure":
      drafts.push(
        { action: `Investigate the first-party failures on ${label} before touching downstream services`, rationale: `${label} shows the earliest abnormal behaviour and mostly first-party errors; ${downstream.length} other service(s) appear to be secondary symptoms.`, priority: p(1), riskLevel: "investigation", expectedOutcome: "Confirms whether the origin is internal or its own upstream dependency (e.g. external API).", sideEffects: "None.", prerequisites: "Log and metric access.", owner: "Owning service team", verification: "Error rate on the origin identified and explained.", rollback: "Not applicable.", requiresApproval: false, evidenceFrom: mine.flatMap((a) => a.evidenceIds) },
        { action: "Review retry amplification (retry budget, backoff, jitter) and circuit breakers in callers", rationale: `${anomalies.some((a) => a.category === "retry_storm") ? "A retry storm was detected" : "Callers are failing and likely retrying"}; unbounded retries multiply load on an already failing dependency.`, priority: p(1), riskLevel: "low_risk_change", expectedOutcome: "Reduced load on the failing dependency.", sideEffects: "More failed requests surfaced to users sooner.", prerequisites: "Feature-flag or config access.", owner: "Caller service teams", verification: "Retry rate and queue growth decline.", rollback: "Revert retry configuration.", requiresApproval: true },
        { action: "Inspect queue backlog growth and consumer capacity", rationale: anomalies.some((a) => a.category === "queue_accumulation") ? "Queue accumulation is occurring while the origin is degraded." : "Queues are a common amplifier in cascades.", priority: p(2), riskLevel: "investigation", expectedOutcome: "Understanding of whether backlog is draining.", sideEffects: "None.", prerequisites: "Broker metrics.", owner: "Platform team", verification: "Queue depth trend turns negative.", rollback: "Not applicable.", requiresApproval: false },
        { action: "Consider temporary load shedding or graceful degradation for non-critical flows", rationale: "Reduces pressure on shared dependencies while the origin is repaired.", priority: p(3), riskLevel: "high_risk_intervention", expectedOutcome: "Stabilised critical workflows.", sideEffects: "Some features are unavailable; customer-visible.", prerequisites: "Business approval; feature flags.", owner: "Incident commander", verification: "Critical workflow success rate recovers.", rollback: "Re-enable flags.", requiresApproval: true },
      );
      break;
    case "disk_exhaustion":
      drafts.push(
        { action: `Identify the largest and fastest-growing storage consumers on ${label} (tables, WAL, temp files, logs)`, rationale: `${describe("disk_usage") || "Disk usage is climbing"}. Knowing what is growing determines whether cleanup, archiving, or expansion is appropriate.`, priority: p(1), riskLevel: "investigation", expectedOutcome: "Ranked list of storage consumers and growth rates.", sideEffects: "None.", prerequisites: "Shell/DB read access.", owner: "DBA / Platform", verification: "Growth source quantified.", rollback: "Not applicable.", requiresApproval: false, evidenceFrom: eid("disk_usage") },
        { action: "Check WAL archiving, replication-slot lag and retention settings", rationale: "Stalled archiving or an inactive replication slot can retain WAL indefinitely.", priority: p(1), riskLevel: "investigation", expectedOutcome: "Rules in/out retained WAL as the cause.", sideEffects: "None.", prerequisites: "Replication monitoring access.", owner: "DBA", verification: "No lagging slots, or lagging slot identified.", rollback: "Not applicable.", requiresApproval: false },
        { action: "Plan volume expansion or approved cleanup before the forecast threshold is reached", rationale: "Disk exhaustion causes hard write failures; expansion is the low-regret mitigation once cause is understood.", priority: p(2), riskLevel: "high_risk_intervention", expectedOutcome: "Headroom while the root cause is fixed.", sideEffects: "Online resize may briefly increase IO latency; deletion is irreversible.", prerequisites: "Snapshot/backup verified; change approval.", owner: "Platform + DBA", verification: "Free space above target and growth slope understood.", rollback: "Restore from snapshot if cleanup removed needed data.", requiresApproval: true },
      );
      break;
    case "deployment_regression":
      drafts.push(
        { action: `Inspect the release diff and the new error templates on ${label}`, rationale: `New error patterns appeared on ${label} after a deployment (${top.factors.find((f) => f.name === "Recent deployment")?.note ?? "deployment nearby"}). Temporal association is not proof; the diff and stack traces are needed.`, priority: p(1), riskLevel: "investigation", expectedOutcome: "Links the new errors to specific code or configuration.", sideEffects: "None.", prerequisites: "Release notes and log access.", owner: "Owning service team", verification: "Failing code path identified.", rollback: "Not applicable.", requiresApproval: false, evidenceFrom: top.supportingEvidence },
        { action: "Compare error rate and latency by version/instance (canary vs previous)", rationale: "If only instances running the new version are affected the deployment is strongly implicated; otherwise look elsewhere.", priority: p(1), riskLevel: "investigation", expectedOutcome: "Version-level attribution.", sideEffects: "None.", prerequisites: "Version label on telemetry.", owner: "SRE", verification: "Clear version split in error rate.", rollback: "Not applicable.", requiresApproval: false },
        { action: "Prepare (do not yet execute) a rollback plan and verify schema/data compatibility", rationale: "Rollback is effective only if the previous version is compatible with data written since the release.", priority: p(2), riskLevel: "high_risk_intervention", expectedOutcome: "A tested, approved rollback path ready if the diff confirms the regression.", sideEffects: "Rollback may drop newly released functionality and can fail if migrations are not reversible.", prerequisites: "Approval; migration compatibility check.", owner: "Release manager + service team", verification: "Error templates stop appearing; latency returns to baseline.", rollback: "Roll forward with a fix.", requiresApproval: true },
      );
      break;
    case "queue_backlog":
      drafts.push(
        { action: `Compare message arrival rate with consumer throughput on ${label}`, rationale: `${describe("queue_depth") || "Queue depth is growing"}. Determining whether producers surged or consumers slowed decides the remedy.`, priority: p(1), riskLevel: "investigation", expectedOutcome: "Arrival vs processing rates quantified.", sideEffects: "None.", prerequisites: "Broker and worker metrics.", owner: "Platform team", verification: "Rate gap measured.", rollback: "Not applicable.", requiresApproval: false, evidenceFrom: eid("queue_depth") },
        { action: "Evaluate worker capacity: concurrency, CPU, and per-job duration", rationale: "Rising job duration or saturated workers reduce drain rate.", priority: p(1), riskLevel: "investigation", expectedOutcome: "Identifies whether capacity or a slow job type is limiting throughput.", sideEffects: "None.", prerequisites: "Worker metrics.", owner: "Owning service team", verification: "Bottleneck identified.", rollback: "Not applicable.", requiresApproval: false },
        { action: "If the gap is confirmed, scale consumers or throttle low-priority producers", rationale: "Restores drain rate without discarding messages.", priority: p(2), riskLevel: "high_risk_intervention", expectedOutcome: "Queue depth trends down.", sideEffects: "Extra load on downstream DB; throttling delays some workflows.", prerequisites: "Downstream headroom check; approval.", owner: "On-call SRE", verification: "Depth and oldest-message age fall.", rollback: "Scale back consumers / remove throttle.", requiresApproval: true },
      );
      break;
    case "dependency_degradation":
      drafts.push(
        { action: `Inspect saturation and error sources inside ${label} (thread pools, CPU, session/store latency)`, rationale: `${label} is the common dependency of ${downstream.length} affected service(s); ${describe("response_time") || "its latency deviated"}${m("cpu_usage") ? `; ${describe("cpu_usage")}` : ""}.`, priority: p(1), riskLevel: "investigation", expectedOutcome: "Pinpoints the internal bottleneck.", sideEffects: "None.", prerequisites: "Service diagnostics.", owner: "Owning service team", verification: "Bottleneck identified.", rollback: "Not applicable.", requiresApproval: false, evidenceFrom: mine.flatMap((a) => a.evidenceIds) },
        { action: `Verify timeout, retry and fallback behaviour in callers of ${label}`, rationale: "Callers report authorization/upstream errors; aggressive retries and long timeouts increase pressure.", priority: p(2), riskLevel: "low_risk_change", expectedOutcome: "Bounded caller impact.", sideEffects: "Callers may fail faster.", prerequisites: "Config access.", owner: "Caller teams", verification: "Caller error rate stops tracking dependency latency.", rollback: "Revert config.", requiresApproval: false },
        { action: `Check the health of ${label}'s own dependencies (cache, database)`, rationale: "The visible degradation may originate one hop deeper.", priority: p(2), riskLevel: "investigation", expectedOutcome: "Confirms or rules out a deeper cause.", sideEffects: "None.", prerequisites: "Dependency dashboards.", owner: "SRE", verification: "Dependency latency compared with baseline.", rollback: "Not applicable.", requiresApproval: false },
      );
      break;
    default:
      drafts.push({ action: `Investigate the earliest anomaly on ${label} (${top.factors[0]?.note ?? "see evidence"})`, rationale: "The pattern does not match a known failure signature; start from the earliest deviation and gather more telemetry.", priority: p(2), riskLevel: "investigation", expectedOutcome: "A clearer hypothesis.", sideEffects: "None.", prerequisites: "Log and metric access.", owner: "On-call engineer", verification: "Cause class identified.", rollback: "Not applicable.", requiresApproval: false, evidenceFrom: mine.flatMap((a) => a.evidenceIds) });
  }
  if (inc.limitations.some((l) => l.startsWith("No telemetry"))) {
    drafts.push({ action: "Close telemetry gaps for unmonitored dependencies", rationale: inc.limitations.find((l) => l.startsWith("No telemetry"))!, priority: "P3", riskLevel: "low_risk_change", expectedOutcome: "Higher-confidence future analysis.", sideEffects: "Additional telemetry volume/cost.", prerequisites: "Exporter access.", owner: "Platform / Observability", verification: "Dependency appears in the Data Sources service list.", rollback: "Disable exporter.", requiresApproval: false });
  }
  return drafts.map((d, i) => {
    const { evidenceFrom, ...rest } = d;
    return { ...rest, id: `rec-${inc.id}-${i + 1}`, incidentId: inc.id, service: svc, evidenceIds: [...new Set([...(evidenceFrom ?? []), ...top.supportingEvidence])].slice(0, 6) };
  });
}
