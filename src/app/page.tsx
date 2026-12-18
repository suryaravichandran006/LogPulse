"use client";
import Link from "next/link";
import { useApp } from "@/components/AppProvider";
import { RiskTimelineChart } from "@/components/charts";
import { EvidenceChip, IncidentTable, ModeNotice, RecCard } from "@/components/common";
import { Card, Disclosure, Empty, HealthBadge, PageHeader, RiskBadge, Stat, fmtDT, fmtTime, healthColor, pctf } from "@/components/ui";
import { useRouter } from "next/navigation";

const KIND_LABEL: Record<string, string> = { deployment: "Deployment", anomaly: "Anomaly", error_burst: "Error burst", risk_escalation: "Risk escalation", prediction: "Prediction", recovery: "Recovery", restart: "Restart" };

export default function Overview() {
  const { analysis: a, datasetId } = useApp();
  const router = useRouter();
  if (!a) return <Empty title="No analysis available" hint="Pick a dataset in the header." />;
  const cfg = { high: a.system.thresholds?.high ?? 50, critical: a.system.thresholds?.critical ?? 75 };
  const top = a.incidents[0];
  const hiSvc = [...a.services].sort((x, y) => y.risk.score - x.risk.score)[0];
  const next = a.incidents.filter((i) => i.riskScore >= 25).slice(0, 5);
  const recs = a.recommendations.filter((r) => next.some((i) => i.id === r.incidentId) && (r.priority === "P1" || r.priority === "P2")).slice(0, 4);
  const sysTone = { healthy: "text-emerald-300", degraded: "text-amber-300", at_risk: "text-orange-300", critical: "text-red-300", unknown: "text-slate-300" }[a.system.health];
  const forecast = top?.predictedWindow ? { from: top.predictedWindow.fromMs, to: top.predictedWindow.toMs, label: "forecast window (hypothetical)" } : null;
  return (
    <div className="space-y-4">
      <PageHeader title="Overview" subtitle="Is the system healthy? What is most likely to fail? What should an engineer investigate first?" />
      <ModeNotice />
      {!a.baselineReady && <Disclosure tone="warn">The baseline period has not completed at this analysis time, so health and risk are <b>unknown</b>, not healthy. Open Incident Replay and advance time.</Disclosure>}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="System health" value={<span className={sysTone}>{a.system.health.replace("_", " ")}</span>} sub={`worst of ${a.services.filter((s) => s.status !== "unknown").length} observed services`} />
        <Stat label="Highest-risk service" value={<span className="text-base">{hiSvc?.label ?? "—"}</span>} sub={hiSvc ? <span className="flex flex-wrap items-center gap-1"><RiskBadge cls={hiSvc.risk.riskClass} score={hiSvc.risk.score} />{hiSvc.risk.failureProbability != null && <span className="tabnum text-[10px]">P(fail) {pctf(hiSvc.risk.failureProbability, 0)}</span>}</span> : undefined} hint="Heuristic risk score (0-100) shown alongside calibrated ML failure probability" />
        <Stat label="Active incidents" value={a.system.activeIncidents} sub={`${a.incidents.length} candidate(s) in total`} />
        <Stat label="Services at risk" value={a.system.servicesAtRisk} sub="at risk or critical" />
        <Stat label="Critical anomalies" value={a.system.criticalAnomalies} sub="ongoing" tone={a.system.criticalAnomalies ? "text-red-300" : undefined} />
        <Stat label="Telemetry coverage" value={pctf(a.system.coverage, 0)} sub="services with usable data" />
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <Card className="xl:col-span-2" title="Predictive risk timeline" subtitle="Observed system risk (max of service risk scores) at each completed window. Shaded region = forecast estimate, not an outage.">
          {a.riskTimeline.length > 1 ? <RiskTimelineChart data={a.riskTimeline.map((r) => ({ ts: r.ts, system: r.system }))} asOf={a.asOfMs} {...cfg} forecast={forecast} /> : <Empty title="Not enough history" />}
        </Card>
        <Card title="Investigate first" subtitle="Top priority incident candidate">
          {top && top.riskScore >= 10 ? (
            <div className="space-y-2 text-[12px]">
              <div className="flex flex-wrap items-center gap-2"><Link href={`/incidents/${top.id}`} className="text-sm font-semibold text-accent hover:underline">{top.id}</Link><RiskBadge cls={top.riskClass} score={top.riskScore} /></div>
              <p className="font-medium">{top.title}</p>
              <p className="text-mute">{top.summary}</p>
              <p><b>Leading hypothesis:</b> {top.hypotheses[0].title} — a ranked hypothesis, not a proven cause.</p>
              {recs[0] && <p><b>First step:</b> {recs[0].action}</p>}
              <div className="flex gap-2"><Link className="rounded border border-accent/50 px-2 py-1 text-accent" href={`/incidents/${top.id}`}>Open incident</Link><Link className="rounded border border-line px-2 py-1" href="/root-cause">Evidence graph</Link></div>
            </div>
          ) : (
            <Empty title="Nothing needs investigation" hint={a.benign.length ? "A benign traffic surge was explained and not escalated." : "All observed services are within learned baselines."} />
          )}
        </Card>
      </div>
      {a.benign.length > 0 && (
        <Card title="Explained, non-incident behaviour">
          {a.benign.map((b) => <p key={b.startMs} className="text-[12px]"><b>{b.title}</b> ({fmtTime(b.startMs)}–{fmtTime(b.endMs)} UTC): {b.explanation}</p>)}
        </Card>
      )}
      <Card title="Priority incidents" subtitle="Ranked by technical risk and configured service criticality" actions={<Link href="/incidents" className="text-[11px] text-accent">All incidents →</Link>}>
        <IncidentTable incidents={a.incidents} workflow={a.workflow} limit={5} />
      </Card>
      <Card title="Service health matrix" subtitle="Missing telemetry is shown as Unknown, never Healthy">
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {a.services.map((s) => (
            <button key={s.service} onClick={() => router.push(`/predictive?service=${s.service}`)} className="rounded border border-line bg-panel2 p-2 text-left text-[12px] hover:border-accent" aria-label={`${s.label}: ${s.status}, risk ${s.risk.score}`}>
              <div className="flex items-center justify-between gap-2"><span className="flex items-center gap-1.5 font-medium"><span className="h-2 w-2 rounded-full" style={{ background: healthColor[s.status] }} aria-hidden />{s.label}</span><HealthBadge status={s.status} /></div>
              <div className="tabnum mt-1 grid grid-cols-3 gap-1 text-[11px] text-mute">
                <span>Risk <b className="text-ink">{s.status === "unknown" ? "—" : s.risk.score.toFixed(0)}</b></span>
                <span>Err <b className="text-ink">{s.errorRate != null ? pctf(s.errorRate) : "n/a"}</b></span>
                <span>Lat <b className="text-ink">{s.latencyMs != null ? `${s.latencyMs.toFixed(0)}ms` : "n/a"}</b></span>
              </div>
              <div className="mt-0.5 text-[10px] text-mute">
                {s.activeAnomalies} active · tier {s.tier} · impact {s.businessImpact?.impactScore ?? "n/a"} · {s.slo.burnAlert !== "none" ? <span className="text-amber-300">{s.slo.burnAlert.replace("_", " ")}</span> : `budget ${s.slo.errorBudgetRemainingPct ?? "n/a"}%`}
              </div>
            </button>
          ))}
        </div>
      </Card>
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="System activity timeline" className="xl:col-span-1" subtitle="Deployments, anomalies, escalations, predictions, recovery">
          <ul className="max-h-80 space-y-1.5 overflow-y-auto text-[12px]">
            {[...a.activity].reverse().slice(0, 18).map((e, i) => (
              <li key={i} className="flex gap-2 border-b border-line/50 pb-1">
                <span className="tabnum w-11 shrink-0 text-mute">{fmtTime(e.ts)}</span>
                <span className="w-24 shrink-0 text-[11px] font-medium text-accent">{KIND_LABEL[e.kind]}</span>
                <span className="min-w-0 break-words"><b>{e.service}</b> — {e.title}</span>
              </li>
            ))}
            {!a.activity.length && <li className="text-mute">No activity yet.</li>}
          </ul>
        </Card>
        <Card title="Recommended actions" className="xl:col-span-1" subtitle="Advisory only. Linked to incident evidence.">
          <div className="space-y-2">
            {recs.map((r) => <div key={r.id}><div className="mb-0.5 text-[11px] text-mute">For <Link className="text-accent" href={`/incidents/${r.incidentId}`}>{r.incidentId}</Link></div><RecCard rec={r} /></div>)}
            {!recs.length && <Empty title="No preventive actions required" />}
          </div>
        </Card>
        <Card title="Latest analysis run" className="xl:col-span-1" subtitle={`${a.run.runId} · ${a.run.status}`} actions={<Link href="/agents" className="text-[11px] text-accent">Details →</Link>}>
          <ul className="space-y-1.5 text-[12px]">
            {a.agents.map((g) => (
              <li key={g.id} className="rounded border border-line p-1.5">
                <div className="flex justify-between"><b>{g.agent}</b><span className={g.status === "completed" ? "text-emerald-300" : "text-amber-300"}>{g.status}</span></div>
                <div className="tabnum text-[11px] text-mute">{g.inputCount.toLocaleString()} {g.inputLabel} → {g.outputCount} {g.outputLabel} · {g.durationMs} ms</div>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-mute">Dataset <code>{datasetId}</code> · {a.run.inputSummary}</p>
          {a.incidents[0] && a.incidents[0].hypotheses[0].supportingEvidence[0] && <div className="mt-1"><EvidenceChip id={a.incidents[0].hypotheses[0].supportingEvidence[0]} label="sample evidence" /></div>}
        </Card>
      </div>
      <p className="text-[11px] text-mute">Time shown in UTC · analysis time {fmtDT(a.asOfMs)} · risk scores are heuristic indicators, not calibrated failure probabilities.</p>
    </div>
  );
}
