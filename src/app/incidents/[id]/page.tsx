"use client";
import { Sections } from "@/components/ui";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { Bot, CheckCheck, Download, Eye, GitBranch, UserRound, XCircle } from "lucide-react";
import { useApp } from "@/components/AppProvider";
import { MetricChart } from "@/components/charts";
import { EvidenceChip, RecCard, statusOf } from "@/components/common";
import {
  Bar,
  Btn,
  Card,
  Disclosure,
  Empty,
  PageHeader,
  RiskBadge,
  SeverityBadge,
  api,
  fmtDT,
  fmtTime,
  inputCls,
} from "@/components/ui";

const OWNERS = ["Priya (SRE on-call)", "Marcus (Payments team)", "Elena (Platform)", "Jon (DBA)"];

export default function IncidentDetail() {
  const { id } = useParams<{ id: string }>();
  const { analysis: a, url, refresh, datasetId, role } = useApp();
  const router = useRouter();
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  if (!a) return <Empty title="No analysis available" />;
  const inc = a.incidents.find((i) => i.id === id);
  if (!inc)
    return (
      <Empty
        title={`Incident ${id} not found at this analysis time`}
        hint="Incidents are derived from data available at the selected analysis time; it may not have emerged yet, or the dataset changed."
      >
        <Link className="mt-2 text-accent" href="/incidents">
          Back to Incident Center
        </Link>
      </Empty>
    );
  const wf = a.workflow[id];
  const recs = a.recommendations.filter((r) => r.incidentId === id);
  const top = inc.hypotheses[0];
  const anoms = a.anomalies.filter((x) => inc.anomalyIds.includes(x.id));
  const canInvestigate = role === "admin" || role === "sre" || role === "analyst";
  const canWorkflow = role === "admin" || role === "sre";
  const patch = async (body: object, ok?: string) => {
    try {
      await api(url(`incidents/${id}`), { method: "PATCH", body: JSON.stringify(body) });
      setMsg(ok ?? "Saved to organization workflow state.");
      refresh();
      return true;
    } catch (e) {
      setMsg((e as Error).message);
      return false;
    }
  };
  const simulate = async (recommendationId: string) => {
    try {
      const r = await api<{ message: string }>(url(`incidents/${id}/simulate`), {
        method: "POST",
        body: JSON.stringify({ recommendationId }),
      });
      setMsg(r.message);
      refresh();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const feedback = (label: string, targetType = "incident", targetId = id) =>
    api("/api/v1/feedback", { method: "POST", body: JSON.stringify({ datasetId, targetType, targetId, label }) })
      .then(() => setMsg(`Feedback “${label.replace(/_/g, " ")}” stored for evaluation (no automatic tuning).`))
      .catch((e) => setMsg(e.message));
  const topSvcAnoms = anoms.filter((x) => x.service === top.service && x.severity !== "info").slice(0, 3);
  const logEv = [...new Set([...top.supportingEvidence, ...anoms.flatMap((x) => x.evidenceIds)])].filter(
    (e) => !e.endsWith("-metric") && a.evidence[e],
  );
  return (
    <div className="space-y-4">
      <PageHeader title={`${inc.id} · ${inc.title}`} subtitle={inc.summary}>
        <SeverityBadge sev={inc.severity} />
        <RiskBadge cls={inc.riskClass} score={inc.riskScore} />
        <span className="rounded border border-line px-2 py-0.5 text-xs">
          Status: <b>{statusOf(inc, wf)}</b>
        </span>
      </PageHeader>
      <Disclosure>
        <b>{role}</b> · Audited workflow. All remediation actions remain strictly advisory or safely simulated — no
        production infrastructure is ever modified automatically.
      </Disclosure>
      <Card
        title="Triage actions"
        actions={
          msg && (
            <span className="text-sm text-ink" role="status">
              {msg}
            </span>
          )
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <Btn
            variant="primary"
            disabled={!canInvestigate}
            onClick={() => patch({ status: "investigating" }, "Acknowledged: now investigating.")}
          >
            <Eye className="h-3.5 w-3.5" /> Acknowledge
          </Btn>
          <select
            className={inputCls}
            disabled={!canWorkflow}
            value={wf?.owner ?? ""}
            onChange={(e) => patch({ owner: e.target.value || null })}
            aria-label="Assign owner"
          >
            <option value="">Assign owner…</option>
            {OWNERS.map((o) => (
              <option key={o}>{o}</option>
            ))}
          </select>
          <details className="triage">
            <summary className="action">More actions</summary>
            <div className="flex flex-wrap gap-2 pt-2">
              <Btn disabled={!canWorkflow} onClick={() => patch({ status: "mitigated" })}>
                Mark mitigated
              </Btn>
              <Btn
                disabled={!canWorkflow}
                onClick={async () => {
                  if (!confirm("Resolve this incident and record confirmation?")) return;
                  if (await patch({ status: "resolved" })) await feedback("confirmed_incident");
                }}
              >
                <CheckCheck className="h-3.5 w-3.5" /> Resolve
              </Btn>
              <Btn
                variant="danger"
                disabled={!canWorkflow}
                onClick={async () => {
                  if (!confirm("Dismiss this incident as a false positive?")) return;
                  if (await patch({ status: "dismissed" })) await feedback("false_positive");
                }}
              >
                <XCircle className="h-3.5 w-3.5" /> Dismiss as false positive
              </Btn>
              <Btn disabled={!canWorkflow} onClick={() => patch({ status: "auto" })} variant="ghost">
                Reset status
              </Btn>
              <a className="export" href={url("export", { type: "incident", id })}>
                <Download className="h-3.5 w-3.5" /> Export Markdown
              </a>
              <a className="export" href={url("export", { type: "incident", id, format: "json" })}>
                <Download className="h-3.5 w-3.5" /> Export JSON
              </a>
            </div>
          </details>
          <Btn onClick={() => router.push("/root-cause?incident=" + encodeURIComponent(id))}>
            <GitBranch className="h-3.5 w-3.5" /> Evidence graph
          </Btn>
          <Btn onClick={() => router.push(`/advisor?incident=${id}`)}>
            <Bot className="h-3.5 w-3.5" /> Ask advisor
          </Btn>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-mute">
          Feedback:
          {[
            ["true_positive", "True positive"],
            ["incorrect_root_cause", "Incorrect root cause"],
          ].map(([l, t]) => (
            <Btn key={l} variant="ghost" onClick={() => feedback(l)}>
              {t}
            </Btn>
          ))}
          {wf?.owner && (
            <span className="flex items-center gap-1">
              <UserRound className="h-3 w-3" /> Owner: {wf.owner}
            </span>
          )}
        </div>
      </Card>
      <Sections labels={["Summary", "Root cause", "Evidence", "Impact", "Remediation", "Similar incidents", "Notes"]}>
        <>
          {" "}
          <div className="grid gap-4 lg:grid-cols-3">
            <Card title="Assessment" className="lg:col-span-1">
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                <dt className="text-mute">Risk score</dt>
                <dd className="tabnum">
                  {inc.riskScore}/100 <span className="text-mute">(heuristic, not a probability)</span>
                </dd>
                <dt className="text-mute">Evidence strength</dt>
                <dd className="capitalize">
                  {inc.evidenceStrength.label} ({inc.evidenceStrength.index}/100){" "}
                  <span className="text-mute normal-case">— separate from risk</span>
                </dd>
                <dt className="text-mute">Business priority</dt>
                <dd className="tabnum">{inc.businessPriority}</dd>
                <dt className="text-mute">First observed</dt>
                <dd>{fmtDT(inc.firstObservedMs)}</dd>
                <dt className="text-mute">Confirmed</dt>
                <dd>{fmtDT(inc.confirmedAtMs)}</dd>
                <dt className="text-mute">Predicted window</dt>
                <dd>
                  {inc.predictedWindow
                    ? `${fmtTime(inc.predictedWindow.fromMs)}–${fmtTime(inc.predictedWindow.toMs)} UTC (${inc.predictedWindow.metric.replace(/_/g, " ")} on ${inc.predictedWindow.service}; threshold crossing ≠ outage)`
                    : "Not estimable (insufficient or unstable trend, or no limit approaching)"}
                </dd>
                <dt className="text-mute">Affected</dt>
                <dd>{inc.affectedServices.join(", ")}</dd>
                <dt className="text-mute">State</dt>
                <dd>{inc.active ? "Anomalies ongoing" : "Anomalies subsided"}</dd>
              </dl>
              <ul className="mt-2 list-disc pl-4 text-xs text-mute">
                {inc.evidenceStrength.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </Card>
            <Card
              title="Incident timeline"
              className="lg:col-span-2"
              subtitle="Chronological evidence; deployments are shown as associations only"
            >
              <ol className="max-h-72 space-y-1 overflow-y-auto text-sm">
                {inc.timeline.map((t, i) => (
                  <li key={i} className="flex gap-2 border-l-2 border-line pl-2">
                    <span className="tabnum w-11 shrink-0 text-mute">{fmtTime(t.ts)}</span>
                    <span className="w-32 shrink-0 text-xs text-accent">{t.kind.replace(/_/g, " ")}</span>
                    <span>
                      <b>{t.service}</b> — {t.title}
                    </span>
                  </li>
                ))}
              </ol>
            </Card>
          </div>
        </>
        <>
          {" "}
          <Card
            title="Root-cause hypotheses (ranked, not proven)"
            subtitle="Transparent weighted evidence; contradictions and alternatives are listed explicitly"
          >
            <div className="grid gap-3 lg:grid-cols-2">
              {inc.hypotheses.slice(0, 4).map((h, i) => (
                <div key={h.id} className="rounded border border-line bg-panel2 p-2.5 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <b>
                      {i + 1}. {h.title}
                    </b>
                    <span className="tabnum rounded bg-accent/20 px-1.5 text-accent">{h.score}</span>
                  </div>
                  <div className="text-xs capitalize text-mute">{h.role.replace(/_/g, " ")}</div>
                  <ul className="mt-1.5 space-y-1">
                    {h.factors.map((f) => (
                      <li key={f.name}>
                        <div className="flex justify-between">
                          <span>{f.name}</span>
                          <span className="tabnum text-mute">
                            {Math.round(f.value * 100)}% × {f.weight}
                          </span>
                        </div>
                        <Bar value={f.value} label={f.name} />
                        <div className="text-xs text-mute">{f.note}</div>
                      </li>
                    ))}
                  </ul>
                  {h.contradictingEvidence.length > 0 && (
                    <p className="mt-1.5 text-xs text-amber-300">
                      Contradicting / uncertain: {h.contradictingEvidence.join(" ")}
                    </p>
                  )}
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {h.supportingEvidence.slice(0, 4).map((e) => (
                      <EvidenceChip key={e} id={e} />
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <div className="mt-3 text-sm">
              <b>Alternative explanations:</b>
              <ul className="list-disc pl-5 text-mute">
                {inc.alternatives.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </div>
          </Card>
        </>
        <>
          {" "}
          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="Relevant metric windows" subtitle={`Leading service: ${top.service}`}>
              <div className="space-y-3">
                {topSvcAnoms.map((x) => {
                  const ev = a.evidence[`ev-${x.id}-metric`];
                  return ev?.series ? (
                    <div key={x.id}>
                      <div className="text-xs text-mute">
                        {x.metric.replace(/_/g, " ")} · {x.severity} · baseline {x.expected}
                      </div>
                      <MetricChart
                        series={ev.series}
                        baseline={x.expected}
                        region={{ from: x.startMs, to: x.endMs }}
                        label={x.metric}
                        height={130}
                      />
                    </div>
                  ) : null;
                })}
                {!topSvcAnoms.length && <Empty title="No metric anomalies on the leading service" />}
              </div>
            </Card>
            <Card title="Supporting logs & evidence" subtitle="Click to inspect raw (redacted) log events">
              <ul className="space-y-1.5 text-sm">
                {logEv.slice(0, 10).map((e) => (
                  <li key={e} className="flex flex-wrap items-center gap-2">
                    <EvidenceChip id={e} />
                    <span className="text-mute">{a.evidence[e].summary.slice(0, 140)}</span>
                  </li>
                ))}
                {!logEv.length && <li className="text-mute">No log evidence attached.</li>}
              </ul>
            </Card>
          </div>
        </>
        <>
          {" "}
          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="Blast radius" subtitle={`Severity: ${inc.blastRadius.severity}`}>
              <div className="space-y-1.5 text-sm">
                <p>
                  <b>Observed impact:</b> {inc.blastRadius.directlyAffected.join(", ")}
                </p>
                <p>
                  <b>Potential (hypothetical, not observed):</b>{" "}
                  {inc.blastRadius.potentiallyAffected.join(", ") || "none identified"}
                </p>
                <p>
                  <b>Likely propagation path:</b> {inc.blastRadius.propagationPath.join(" → ")}
                </p>
                <ul className="list-disc pl-5">
                  {inc.blastRadius.workflows.map((w) => (
                    <li key={w.name}>
                      {w.name}:{" "}
                      <span className={w.status === "observed_impact" ? "text-orange-300" : "text-amber-300"}>
                        {w.status.replace(/_/g, " ")}
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="text-xs text-mute">{inc.blastRadius.note}</p>
              </div>
            </Card>
            <Card title="Data quality limitations & agent summary">
              <ul className="list-disc pl-5 text-sm text-mute">
                {[
                  ...inc.limitations,
                  ...anoms
                    .flatMap((x) => x.limitations)
                    .filter((v, i, s) => s.indexOf(v) === i)
                    .slice(0, 3),
                ].map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
              <ul className="mt-2 space-y-1 text-xs">
                {a.agents.slice(0, 4).map((g) => (
                  <li key={g.id}>
                    <b>{g.agent}:</b> <span className="text-mute">{g.summary}</span>
                  </li>
                ))}
              </ul>
            </Card>
          </div>
        </>
        <>
          {" "}
          <Card
            title="Recommendations & approvals"
            subtitle="Investigation first; interventions need explicit SRE/Admin approval; actions are advisory or safely simulated only"
          >
            <div className="grid gap-2 lg:grid-cols-2">
              {recs.map((r) => (
                <RecCard
                  key={r.id}
                  rec={r}
                  reviewed={wf?.reviewedRecs.includes(r.id)}
                  onReview={
                    canInvestigate
                      ? (v) => patch({ reviewRec: { id: r.id, reviewed: v } }, v ? "Marked reviewed." : "Unmarked.")
                      : undefined
                  }
                  approval={wf?.approvals?.[r.id]}
                  canApprove={canWorkflow}
                  onApprove={(status) => {
                    if (confirm(`Record this recommendation as ${status}? No action will run.`))
                      void patch({ approveRec: { id: r.id, status } }, `Recommendation ${status}.`);
                  }}
                  onSimulate={() => simulate(r.id)}
                />
              ))}
            </div>
            <div className="mt-2 flex gap-1 text-xs text-mute">
              Rate usefulness:{" "}
              {recs.slice(0, 1).map((r) => (
                <span key={r.id} className="flex gap-1">
                  <Btn
                    disabled={!canInvestigate}
                    variant="ghost"
                    onClick={() => feedback("useful_recommendation", "recommendation", r.id)}
                  >
                    Useful
                  </Btn>
                  <Btn
                    disabled={!canInvestigate}
                    variant="ghost"
                    onClick={() => feedback("unhelpful_recommendation", "recommendation", r.id)}
                  >
                    Unhelpful
                  </Btn>
                </span>
              ))}{" "}
              (first recommendation)
            </div>
          </Card>
        </>
        <>
          {" "}
          {!inc.similarIncidents?.length && <Empty title="No similar incidents" />}
          {inc.similarIncidents && inc.similarIncidents.length > 0 && (
            <Card
              title="Similar historical incidents"
              subtitle="Ranked by anomaly category, metric signature & hypothesis overlap (excluding current dataset)"
            >
              <ul className="space-y-1.5 text-sm">
                {inc.similarIncidents.map((s) => (
                  <li
                    key={s.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-line bg-panel2 px-2.5 py-1.5"
                  >
                    <div>
                      <b className="text-accent">{s.id}</b> · {s.title}{" "}
                      <span className="text-mute">({s.rootCause.replace(/_/g, " ")})</span>
                    </div>
                    <span className="tabnum rounded border border-line px-1.5 py-0.5 text-xs">
                      {Math.round(s.similarity * 100)}% match
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
        <>
          {" "}
          <Card title="Investigation notes (persisted)">
            <ul className="mb-2 space-y-1 text-sm">
              {(wf?.notes ?? []).map((n, i) => (
                <li key={i}>
                  <span className="text-mute">{n.at.slice(0, 16).replace("T", " ")}</span> — {n.text}
                </li>
              ))}
              {!wf?.notes.length && <li className="text-mute">No notes yet.</li>}
            </ul>
            <form
              className="flex gap-2"
              onSubmit={async (e) => {
                e.preventDefault();
                if (note.trim() && (await patch({ note }))) {
                  setNote("");
                }
              }}
            >
              <input
                className={`${inputCls} flex-1`}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Add an investigation note…"
                maxLength={2000}
                aria-label="Investigation note"
              />
              <Btn type="submit" disabled={!canInvestigate || !note.trim()} variant="primary">
                Add note
              </Btn>
            </form>
          </Card>
        </>
      </Sections>{" "}
    </div>
  );
}
