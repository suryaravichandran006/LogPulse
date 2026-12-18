import { compileRedactor, redactUnknown, type RedactionOptions } from "./redact";
import type { AnalysisResult, Incident } from "./types";

const DEFAULT_REDACT: RedactionOptions = { emails: true, customPatterns: [] };

const esc = (v: unknown, redactor: (s: string) => { text: string }) => {
  const raw = v == null ? "" : String(v);
  const s = redactor(raw).text;
  // Neutralize spreadsheet formula injection even with leading whitespace/tabs/CR/LF
  const safe = /^[\s\u0000-\u001f]*[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function toCsv(rows: Record<string, unknown>[], redaction: RedactionOptions = DEFAULT_REDACT): string {
  if (!rows.length) return "";
  const runRedact = compileRedactor(redaction);
  const cols = Object.keys(rows[0]);
  return [
    cols.map((c) => esc(c, runRedact)).join(","),
    ...rows.map((r) => cols.map((c) => esc(r[c], runRedact)).join(",")),
  ].join("\n");
}

const iso = (ms: number) => new Date(ms).toISOString();

export function anomaliesCsv(res: AnalysisResult, redaction: RedactionOptions = DEFAULT_REDACT) {
  return toCsv(
    res.anomalies.map((a) => ({
      id: a.id,
      service: a.service,
      category: a.category,
      metric: a.metric,
      severity: a.severity,
      start: iso(a.startMs),
      end: iso(a.endMs),
      confirmed_at: iso(a.confirmedAtMs),
      observed: a.observed,
      expected: a.expected,
      deviation_z: a.deviation,
      method: a.method,
      ongoing: a.ongoing,
      benign: a.benign ?? false,
      evidence: a.evidenceIds.join("|"),
    })),
    redaction,
  );
}

export function predictionsCsv(res: AnalysisResult, redaction: RedactionOptions = DEFAULT_REDACT) {
  return toCsv(
    res.predictions.map((p) => ({
      id: p.id,
      service: p.service,
      category: p.category,
      metric: p.metric,
      status: p.status,
      risk_score: p.riskScore,
      risk_class: p.riskClass,
      failure_probability: p.failureProbability ?? "",
      horizon_min: p.horizonMinutes,
      threshold: p.threshold,
      current: p.current,
      eta_from: p.etaWindow ? iso(p.etaWindow.fromMs) : "",
      eta_to: p.etaWindow ? iso(p.etaWindow.toMs) : "",
      method: p.method,
      data_sufficiency: p.dataSufficiency,
    })),
    redaction,
  );
}

export function sanitizeJsonExport<T>(data: T, redaction: RedactionOptions = DEFAULT_REDACT): T {
  return redactUnknown(data, redaction);
}

export function incidentMarkdown(
  res: AnalysisResult,
  inc: Incident,
  extra?: { status?: string; owner?: string | null; notes?: { at: string; text: string }[]; approvals?: Record<string, { status: string; by: string; at: string }> },
  redaction: RedactionOptions = DEFAULT_REDACT,
): string {
  const runRedact = compileRedactor(redaction);
  const recs = res.recommendations.filter((r) => r.incidentId === inc.id);
  const t = (ms: number) => iso(ms).replace("T", " ").slice(0, 16) + "Z";
  const L: string[] = [];
  L.push(`# Incident report ${inc.id}: ${inc.title}`, "");
  L.push(`> Dataset: **${res.dataset.name}**${res.dataset.synthetic ? " (SYNTHETIC data)" : ""} · analysis time ${t(res.asOfMs)} · run \`${res.run.runId}\` · ${res.run.algorithmVersion}`, "> Historical/replayed telemetry — not a live production incident.", "");
  L.push("## Executive summary", inc.summary, "", `- Status: ${extra?.status && extra.status !== "auto" ? extra.status : inc.phase}${extra?.owner ? ` (owner: ${extra.owner})` : ""}`, `- Severity: ${inc.severity}; heuristic risk score ${inc.riskScore}/100 (${inc.riskClass})${inc.failureProbability != null ? `; calibrated failure probability ${(inc.failureProbability * 100).toFixed(1)}%` : ""}`, `- Evidence strength: ${inc.evidenceStrength.label} (${inc.evidenceStrength.index}/100)`, `- Affected services: ${inc.affectedServices.join(", ")}`);
  if (inc.predictedWindow) L.push(`- Forecast: ${inc.predictedWindow.metric.replace(/_/g, " ")} on ${inc.predictedWindow.service} may reach its limit between ${t(inc.predictedWindow.fromMs)} and ${t(inc.predictedWindow.toMs)} (threshold crossing ≠ outage)`);
  L.push("", "## Timeline", ...inc.timeline.map((e) => `- ${t(e.ts)} — **${e.service}** — ${e.title}`), "");
  L.push("## Root-cause hypotheses (ranked, not proven)");
  inc.hypotheses.slice(0, 4).forEach((h, i) => {
    L.push(`${i + 1}. **${h.title}** — score ${h.score}/100 (${h.role.replace(/_/g, " ")})`, ...h.factors.map((f) => `   - ${f.name}: ${Math.round(f.value * 100)}% — ${f.note}`));
    if (h.contradictingEvidence.length) L.push(`   - Contradicting/uncertain: ${h.contradictingEvidence.join(" ")}`);
  });
  L.push("", "## Supporting evidence", ...inc.hypotheses[0].supportingEvidence.map((id) => res.evidence[id]).filter(Boolean).map((e) => `- ${e.title}: ${e.summary} (${e.eventIds.length} event ref(s): ${e.eventIds.slice(0, 5).join(", ")})`));
  L.push("", "## Blast radius", `- Observed: ${inc.blastRadius.directlyAffected.join(", ")}`, `- Potential (hypothetical): ${inc.blastRadius.potentiallyAffected.join(", ") || "none"}`, `- Propagation path: ${inc.blastRadius.propagationPath.join(" → ")}`, "");
  if (inc.similarIncidents?.length) {
    L.push("## Similar historical incidents", ...inc.similarIncidents.map((s) => `- **${s.id}** (${Math.round(s.similarity * 100)}% match): ${s.title}`), "");
  }
  L.push("## Recommended actions (advisory only; nothing is executed automatically)", ...recs.map((r) => {
    const ap = extra?.approvals?.[r.id];
    const apText = ap ? ` · Approval: **${ap.status}** by ${ap.by} at ${ap.at.slice(0, 16)}` : "";
    return `- **${r.priority}** ${r.action}\n  - Why: ${r.rationale}\n  - Risk level: ${r.riskLevel.replace(/_/g, " ")}${r.requiresApproval ? " — **requires human approval**" : ""}${apText}\n  - Verify: ${r.verification}\n  - Rollback: ${r.rollback}\n  - Owner: ${r.owner}`;
  }), "");
  L.push("## Alternative explanations & limitations", ...inc.alternatives.map((a) => `- ${a}`), ...inc.limitations.map((a) => `- ${a}`), "");
  if (extra?.notes?.length) L.push("## Investigation notes", ...extra.notes.map((n) => `- ${n.at}: ${n.text}`), "");
  L.push("## Methodology", "Hybrid ML + statistical anomaly detection (Isolation Forest + robust z-score + load-normalized OLS); union-find correlation; weighted hypothesis ranking; Theil-Sen + conformal residual threshold forecasts; calibrated Logistic+Platt failure probabilities; playbook-based advisory recommendations. See README for details.");
  return runRedact(L.join("\n")).text;
}
