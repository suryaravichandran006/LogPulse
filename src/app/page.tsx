"use client";
import { useState } from "react";
import { Btn, inputCls } from "@/components/ui";
import Link from "next/link";
import { useApp } from "@/components/AppProvider";
import { RiskTimelineChart } from "@/components/charts";
import { EvidenceChip, IncidentTable, RecCard } from "@/components/common";
import {
  Card,
  Disclosure,
  Empty,
  HealthBadge,
  PageHeader,
  RiskBadge,
  Stat,
  fmtDT,
  fmtTime,
  healthColor,
  pctf,
} from "@/components/ui";
import { useRouter } from "next/navigation";

const KIND_LABEL: Record<string, string> = {
  deployment: "Deployment",
  anomaly: "Anomaly",
  error_burst: "Error burst",
  risk_escalation: "Risk escalation",
  prediction: "Prediction",
  recovery: "Recovery",
  restart: "Restart",
};

export default function Overview() {
  const { analysis: a, datasetId, refresh, loading } = useApp();
  const [minutes, setMinutes] = useState(0);
  const [sort, setSort] = useState("Risk");
  const router = useRouter();
  if (!a) return <Empty title="No analysis available" hint="Pick a dataset in the header." />;
  const cfg = { high: a.system.thresholds?.high ?? 50, critical: a.system.thresholds?.critical ?? 75 };
  const top = a.incidents[0];
  const ranked = [...a.services].sort((x, y) =>
    sort === "Name" ? x.label.localeCompare(y.label) : y.risk.score - x.risk.score,
  );
  const windowStart = a.asOfMs - minutes * 60000;
  const history = a.riskTimeline.filter((r) => Object.keys(r.perService).length > 0 && (!minutes || r.ts >= windowStart));
  const breach = a.predictions
    .filter((p) => p.status === "forecast" && p.etaWindow && p.etaWindow.toMs >= a.asOfMs)
    .sort((x, y) => x.etaWindow!.fromMs - y.etaWindow!.fromMs)[0];
  const next = a.incidents.filter((i) => i.riskScore >= 25).slice(0, 5);
  const lead = a.services.filter((x) => x.status !== "unknown").sort((x, y) => y.risk.score - x.risk.score)[0];
  const recs = a.recommendations
    .filter((r) => next.some((i) => i.id === r.incidentId) && (r.priority === "P1" || r.priority === "P2"))
    .slice(0, 4);
  const sysTone = {
    healthy: "text-emerald-300",
    degraded: "text-amber-300",
    at_risk: "text-orange-300",
    critical: "text-red-300",
    unknown: "text-slate-300",
  }[a.system.health];
  function trend(service: string) {
    const values = history.slice(-12).map((r) => r.perService[service]);
    if (values.length < 2 || values.some((v) => !Number.isFinite(v))) return null;
    return (
      <svg
        className="my-2 h-6 w-full text-accent"
        role="img"
        aria-label={`Recent risk from ${values[0]} to ${values[values.length - 1]} of 100`}
        viewBox="0 0 160 28"
        preserveAspectRatio="none"
      >
        <polyline
          points={values.map((v, i) => [(160 * i) / (values.length - 1), 26 - 0.24 * v].join(",")).join(" ")}
          stroke="currentColor"
          vectorEffect="non-scaling-stroke"
          fill="none"
          strokeWidth={2}
        />
      </svg>
    );
  }
  const forecast = breach?.etaWindow
    ? { from: breach.etaWindow.fromMs, to: breach.etaWindow.toMs, label: "Estimate" }
    : null;
  const relativeWindow = forecast
    ? `${Math.max(0, Math.ceil((forecast.from - a.asOfMs) / 60000))}–${Math.max(0, Math.ceil((forecast.to - a.asOfMs) / 60000))} min`
    : null;
  const forecastService = a.services.find((service) => service.service === breach?.service)?.label ?? breach?.service;
  const headline = !a.baselineReady ? "Baseline still forming" : lead ? `${lead.label} leads the risk ranking` : "No services observed at this cutoff";
  return (
    <div className="space-y-4">
      <PageHeader title="Overview" subtitle={a.dataset.name + " · " + fmtDT(a.asOfMs)}>
        <Btn onClick={refresh} disabled={loading}>
          Refresh analysis
        </Btn>
        <Link className="action primary" href="/incidents">
          Incident Center →
        </Link>
      </PageHeader>
      {!a.baselineReady && (
        <Disclosure tone="warn">
          The baseline period has not completed at this analysis time, so health and risk are <b>unknown</b>, not healthy.
          Open Incident Replay and advance time.
        </Disclosure>
      )}
      <section aria-label="Operational briefing" className="grid gap-2 rounded-xl border border-line bg-panel px-5 py-4 lg:grid-cols-[1fr_auto] lg:items-center">
        <div>
          <p className="text-xs font-medium text-accent">Operational briefing</p>
          <h2 className="mt-1 text-xl font-semibold tracking-tight">{headline}</h2>
          <p className="mt-1 text-sm text-mute">
            {a.baselineReady && lead ? `${a.system.servicesAtRisk} of ${a.services.filter((service) => service.status !== "unknown").length} observed services at risk. ` : ""}
            {forecast && forecastService ? `${forecastService}: estimated threshold crossing in ${relativeWindow} from the analysis cutoff.` : "No threshold-crossing window is available."}
          </p>
        </div>
        {forecast && breach && <Link className="action justify-self-start" href={`/predictive?service=${encodeURIComponent(breach.service)}`}>Inspect forecast</Link>}
      </section>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="System health"
          value={<span className={sysTone}>{a.system.health.replace("_", " ")}</span>}
          sub={`worst of ${a.services.filter((s) => s.status !== "unknown").length} observed services`}
        />
        <Stat
          label="Active incidents"
          value={a.system.activeIncidents}
          sub={`${a.incidents.length} candidate(s) in total`}
        />
        <Stat
          label="Services at risk"
          value={lead ? a.system.servicesAtRisk : "—"}
          sub={lead ? "Highest risk · " + lead.label : "No observed services"}
        />
        <Stat
          label="Next threshold"
          value={relativeWindow ?? "—"}
          sub={forecast ? fmtTime(forecast.from) + "–" + fmtTime(forecast.to) + " UTC" : "No estimated crossing"}
        />
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <Card
          className="xl:col-span-2"
          title="Risk trajectory"
          subtitle="Peak service risk · 0–100 · UTC"
          actions={
            <select
              className={inputCls}
              value={minutes}
              aria-label="Risk history"
              onChange={(e) => setMinutes(+e.target.value)}
            >
              <option value={0}>All history</option>
              <option value={60}>Last hour</option>
              <option value={30}>Last 30 min</option>
            </select>
          }
        >
          {history.length > 1 ? (
            <RiskTimelineChart
              height={242}
              data={history.map((r) => ({ ts: r.ts, system: r.system }))}
              asOf={a.asOfMs}
              {...cfg}
              forecast={forecast}
            />
          ) : (
            <Empty title="Not enough history" />
          )}
        </Card>
        <Card title="Investigate first">
          {top && top.riskScore >= 10 ? (
            <div className="space-y-2 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Link href={`/incidents/${top.id}`} className="text-sm font-semibold text-accent hover:underline">
                  {top.id}
                </Link>
                <RiskBadge cls={top.riskClass} score={top.riskScore} />
              </div>
              <p className="font-medium">{top.hypotheses[0]?.title ?? top.title}</p>
              <p className="text-mute">
                {top.affectedServices.length} services · {top.evidenceStrength.label} evidence
                {top.predictedWindow &&
                  " · " + fmtTime(top.predictedWindow.fromMs) + "–" + fmtTime(top.predictedWindow.toMs) + " UTC"}
              </p>
              {!!top.affectedServices.length && <p className="text-mute">{top.affectedServices.join(", ")}</p>}
              {recs[0]?.incidentId === top.id && <p className="text-mute">{recs[0].action}</p>}
              <div className="flex flex-wrap gap-2 pt-2">
                <Link className="action primary" href={"/incidents/" + top.id}>
                  Investigate incident
                </Link>
                <Link className="action" href={"/root-cause?incident=" + top.id}>
                  View evidence
                </Link>
              </div>
            </div>
          ) : (
            <Empty
              title="Nothing needs investigation"
              hint={
                !a.baselineReady
                  ? "The baseline is still forming."
                  : a.benign.length
                    ? "A benign traffic surge was explained and not escalated."
                    : "All observed services are within learned baselines."
              }
            />
          )}
        </Card>
      </div>
      {a.benign.length > 0 && (
        <Card title="Explained, non-incident behaviour">
          {a.benign.map((b) => (
            <p key={b.startMs} className="text-sm">
              <b>{b.title}</b> ({fmtTime(b.startMs)}–{fmtTime(b.endMs)} UTC): {b.explanation}
            </p>
          ))}
        </Card>
      )}
      <details className="fold">
        <summary>Priority incidents · {a.incidents.length} candidates</summary>
        <Card
          title="Priority incidents"
          subtitle="Ranked by technical risk and configured service criticality"
          actions={
            <Link href="/incidents" className="text-xs text-accent">
              All incidents →
            </Link>
          }
        >
          <IncidentTable incidents={a.incidents} workflow={a.workflow} limit={5} />
        </Card>
      </details>
      <Card
        title="Service health matrix"
        subtitle={pctf(a.system.coverage, 0) + " coverage · " + a.system.criticalAnomalies + " critical anomalies"}
        actions={
          <select className={inputCls} value={sort} aria-label="Sort services" onChange={(e) => setSort(e.target.value)}>
            <option>Risk</option>
            <option>Name</option>
          </select>
        }
      >
        <div className="divide-y divide-line">
          {ranked.map((s) => (
            <button
              key={s.service}
              onClick={() => router.push(`/predictive?service=${s.service}`)}
              className="grid w-full items-center gap-2 rounded px-2 py-3 text-left text-sm hover:bg-panel2 md:grid-cols-[minmax(10rem,1.15fr)_minmax(4rem,.5fr)_minmax(8rem,1fr)_minmax(9rem,1fr)]"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-medium">
                  <span className="h-2 w-2 rounded-full" style={{ background: healthColor[s.status] }} aria-hidden />
                  {s.label}
                </span>
                <HealthBadge status={s.status} />
              </div>
              {s.status !== "unknown" && trend(s.service)}
              <div className="tabnum mt-1 grid grid-cols-3 gap-1 text-xs text-mute">
                <span>
                  Risk <b className="text-ink">{s.status === "unknown" ? "—" : s.risk.score.toFixed(0)}</b>
                </span>
                <span>
                  Err <b className="text-ink">{s.errorRate != null ? pctf(s.errorRate) : "n/a"}</b>
                </span>
                <span>
                  Lat <b className="text-ink">{s.latencyMs != null ? `${s.latencyMs.toFixed(0)}ms` : "n/a"}</b>
                </span>
              </div>
              <div className="mt-0.5 text-xs text-mute">
                {s.activeAnomalies} active · tier {s.tier} · impact {s.businessImpact?.impactScore ?? "n/a"} ·{" "}
                {s.slo.burnAlert !== "none" ? (
                  <span className="text-amber-300">{s.slo.burnAlert.replace("_", " ")}</span>
                ) : (
                  `budget ${s.slo.errorBudgetRemainingPct ?? "n/a"}%`
                )}
              </div>
            </button>
          ))}
        </div>
      </Card>
      <div className="grid gap-4 xl:grid-cols-3">
        <Card
          title="System activity timeline"
          className="xl:col-span-1"
          subtitle="Deployments, anomalies, escalations, predictions, recovery"
        >
          <ul tabIndex={0} aria-label="System activity events" className="max-h-80 space-y-1.5 overflow-y-auto text-sm">
            {[...a.activity]
              .reverse()
              .slice(0, 18)
              .map((e, i) => (
                <li key={i} className="flex gap-2 border-b border-line/50 pb-1">
                  <span className="tabnum w-11 shrink-0 text-mute">{fmtTime(e.ts)}</span>
                  <span className="w-24 shrink-0 text-xs font-medium text-accent">{KIND_LABEL[e.kind]}</span>
                  <span className="min-w-0 break-words">
                    <b>{e.service}</b> — {e.title}
                  </span>
                </li>
              ))}
            {!a.activity.length && <li className="text-mute">No activity yet.</li>}
          </ul>
        </Card>
        <Card title="Recommended actions" className="xl:col-span-1" subtitle="Advisory only. Linked to incident evidence.">
          <div className="space-y-2">
            {recs.map((r) => (
              <div key={r.id}>
                <div className="mb-0.5 text-xs text-mute">
                  For{" "}
                  <Link className="text-accent" href={`/incidents/${r.incidentId}`}>
                    {r.incidentId}
                  </Link>
                </div>
                <details>
                  <summary>{r.action}</summary>
                  <RecCard rec={r} />
                </details>
              </div>
            ))}
            {!recs.length && <Empty title="No preventive actions required" />}
          </div>
        </Card>
        <Card
          title="Latest analysis run"
          className="xl:col-span-1"
          subtitle={`${a.run.runId} · ${a.run.status}`}
          actions={
            <Link href="/agents" className="text-xs text-accent">
              Details →
            </Link>
          }
        >
          <ul className="space-y-1.5 text-sm">
            {a.agents.map((g) => (
              <li key={g.id} className="rounded border border-line p-1.5">
                <div className="flex justify-between">
                  <b>{g.agent}</b>
                  <span className={g.status === "completed" ? "text-emerald-300" : "text-amber-300"}>{g.status}</span>
                </div>
                <div className="tabnum text-xs text-mute">
                  {g.inputCount.toLocaleString()} {g.inputLabel} → {g.outputCount} {g.outputLabel} · {g.durationMs} ms
                </div>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-mute">
            Dataset <code>{datasetId}</code> · {a.run.inputSummary}
          </p>
          {a.incidents[0] && a.incidents[0].hypotheses[0].supportingEvidence[0] && (
            <div className="mt-1">
              <EvidenceChip id={a.incidents[0].hypotheses[0].supportingEvidence[0]} label="sample evidence" />
            </div>
          )}
        </Card>
      </div>
      <p className="text-xs text-mute">
        Time shown in UTC · analysis time {fmtDT(a.asOfMs)} · risk scores are heuristic indicators, not calibrated failure
        probabilities.
      </p>
    </div>
  );
}
