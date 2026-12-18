"use client";
import { Sections } from "@/components/ui";
import { useCallback, useEffect, useState } from "react";
import { Download, FlaskConical, XCircle } from "lucide-react";
import { useApp } from "@/components/AppProvider";
import { Stat, Bar, Btn, Card, Disclosure, Empty, PageHeader, Spinner, api, fmtMin, pctf } from "@/components/ui";
import type { AggregateScore, EvaluationResult } from "@/lib/engine/evaluate";
import type { JobRecord } from "@/db/store";

const f = (x: number | null | undefined, d = 2) => (x == null ? "n/a" : x.toFixed(d));

function Row3({
  label,
  a,
  b,
  c,
  fmt = f,
}: {
  label: string;
  a: number | null;
  b: number | null;
  c: number | null;
  fmt?: (x: number | null) => string;
}) {
  return (
    <tr className="border-t border-line">
      <td className="py-1">{label}</td>
      <td className="tabnum font-medium text-accent">{fmt(a)}</td>
      <td className="tabnum">{fmt(b)}</td>
      <td className="tabnum text-mute">{fmt(c)}</td>
    </tr>
  );
}

export default function Evaluation() {
  const { url, role } = useApp();
  const [res, setRes] = useState<EvaluationResult | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<JobRecord | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const canRun = role === "admin" || role === "sre" || role === "analyst";

  const load = useCallback(async () => {
    const r = await api<{ evaluated: boolean; result: EvaluationResult | null }>("/api/v1/evaluation/results");
    setRes(r.result);
  }, []);

  const runDirect = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      setRes(await api<EvaluationResult>("/api/v1/evaluation/runs", { method: "POST" }));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  const runBackground = useCallback(async () => {
    setErr(null);
    try {
      const j = await api<JobRecord>("/api/v1/jobs/evaluation", { method: "POST" });
      setJob(j);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);

  const cancelBg = useCallback(async () => {
    if (!job) return;
    const j = await api<JobRecord>(`/api/v1/jobs/${job.id}/cancel`, { method: "POST" });
    setJob(j);
  }, [job]);

  useEffect(() => {
    let active = true;
    api<{ evaluated: boolean; result: EvaluationResult | null }>("/api/v1/evaluation/results")
      .then((r) => {
        if (active) setRes(r.result);
      })
      .catch((e) => {
        if (active) setErr(e.message);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!job || (job.status !== "running" && job.status !== "queued")) return;
    const t = setInterval(async () => {
      try {
        const j = await api<JobRecord>(`/api/v1/jobs/${job.id}`);
        setJob(j);
        if (j.status === "completed") {
          await load();
        }
      } catch {
        /* ignore poll glitch */
      }
    }, 500);
    return () => clearInterval(t);
  }, [job, load]);

  const lp: AggregateScore | undefined = res?.aggregate.logpulse;
  const ifOnly: AggregateScore | undefined = res?.aggregate.isolationForest;
  const st: AggregateScore | undefined = res?.aggregate.staticBaseline;
  const cal = res?.aggregate.calibration;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Model Evaluation"
        subtitle="Compare detection, forecasting and calibration across chronological splits."
      >
        <Btn variant="primary" disabled={busy || !canRun} onClick={runDirect}>
          <FlaskConical className="h-3.5 w-3.5" /> {res ? "Re-run evaluation" : "Run evaluation"}
        </Btn>
        <Btn disabled={busy || !canRun || job?.status === "running"} onClick={runBackground}>
          Run in background
        </Btn>
        {res && (
          <>
            <a className="export" href={url("export", { type: "evaluation" })}>
              <Download className="h-3.5 w-3.5" /> CSV
            </a>
            <a className="export" href={url("export", { type: "evaluation", format: "json" })}>
              <Download className="h-3.5 w-3.5" /> JSON
            </a>
          </>
        )}
      </PageHeader>
      {err && (
        <p className="text-red-300" role="alert">
          {err}
        </p>
      )}
      {job && (
        <Card
          title={`Background job ${job.id} (${job.status})`}
          actions={
            (job.status === "running" || job.status === "queued") && (
              <Btn variant="danger" onClick={cancelBg}>
                <XCircle className="h-3.5 w-3.5" /> Cancel
              </Btn>
            )
          }
        >
          <div className="space-y-1 text-sm">
            <div className="flex justify-between">
              <span>{job.message}</span>
              <span className="tabnum">{job.progress}%</span>
            </div>
            <Bar value={job.progress / 100} label="Evaluation job progress" />
          </div>
        </Card>
      )}
      {busy && <Spinner label="Replaying 8 synthetic scenarios + 3 LogHub datasets chronologically…" />}
      {res === undefined && !busy && <Spinner />}
      {res === null && !busy && (
        <Empty
          title="Not evaluated"
          hint="No evaluation has been run for the current configuration. Results are never fabricated — run the evaluation to compute them."
        />
      )}
      {res && lp && st && (
        <>
          <section aria-label="Evaluation scope" className="grid gap-3 border-y border-line py-4 sm:grid-cols-3">
            <div><p className="text-xs text-mute">Synthetic scenarios</p><p className="font-medium">{res.aggregate.incidentScenarios} incident · {res.aggregate.benignScenarios} benign</p></div>
            <div><p className="text-xs text-mute">Authentic benchmarks</p><p className="font-medium">{res.loghub?.length ?? 0} LogHub datasets · reported separately</p></div>
            <div><p className="text-xs text-mute">Configuration & evaluation time</p><p className="font-medium">Config {res.configVersion} · <time>{res.runAt}</time></p></div>
          </section>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {[
              ["Precision", lp.precision],
              ["Recall", lp.recall],
              ["F1", lp.f1],
              ["False-positive rate", lp.fpr],
            ].map(([k, v]) => (
              <Stat key={String(k)} label={String(k)} value={pctf(v as number | null)} sub="Hybrid · synthetic steps" />
            ))}
          </div>
          <Sections labels={["Performance", "LogHub", "Scenarios", "Methodology"]}>
            <>
              {" "}
              <div className="grid gap-4 lg:grid-cols-2">
                <Card
                  title="Detector comparison (step-level)"
                  subtitle="Hybrid (ML + Stat) vs Isolation Forest (ML) vs Static Thresholds. Computed chronologically with zero future leakage."
                >
                  <div className="mb-4 grid gap-3">
                    {([["LogPulse Hybrid", lp.f1], ["Isolation Forest", ifOnly?.f1], ["Static Threshold", st.f1]] as const).map(([name, score]) => (
                      <div key={name} className="text-xs">
                        <div className="mb-1 flex justify-between gap-2"><span>{name} · F1</span><strong>{pctf(score ?? null)}</strong></div>
                        {score != null && <Bar value={score} color="var(--accent)" label={name + " F1"} />}
                      </div>
                    ))}
                  </div>
                  <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Exact detector metrics">
                  <table className="w-full text-left text-sm">
                    <thead className="text-xs uppercase text-mute">
                      <tr>
                        <th>Metric</th>
                        <th>LogPulse Hybrid</th>
                        <th>Isolation Forest</th>
                        <th>Static Threshold</th>
                      </tr>
                    </thead>
                    <tbody>
                      <Row3 label="Precision" a={lp.precision} b={ifOnly?.precision ?? null} c={st.precision} />
                      <Row3 label="Recall" a={lp.recall} b={ifOnly?.recall ?? null} c={st.recall} />
                      <Row3 label="F1 score" a={lp.f1} b={ifOnly?.f1 ?? null} c={st.f1} />
                      <Row3 label="False-positive rate" a={lp.fpr} b={ifOnly?.fpr ?? null} c={st.fpr} />
                      <Row3 label="False-negative rate" a={lp.fnr} b={ifOnly?.fnr ?? null} c={st.fnr} />
                      <Row3
                        label="Incident detection rate"
                        a={lp.incidentDetectionRate}
                        b={ifOnly?.incidentDetectionRate ?? null}
                        c={st.incidentDetectionRate}
                        fmt={(x) => pctf(x, 0)}
                      />
                      <Row3
                        label="Warned before onset"
                        a={lp.warnedBeforeOnsetRate}
                        b={ifOnly?.warnedBeforeOnsetRate ?? null}
                        c={st.warnedBeforeOnsetRate}
                        fmt={(x) => pctf(x, 0)}
                      />
                      <Row3
                        label="Mean lead time (min)"
                        a={lp.meanLeadMin}
                        b={ifOnly?.meanLeadMin ?? null}
                        c={st.meanLeadMin}
                        fmt={(x) => f(x, 1)}
                      />
                      <Row3
                        label="Median lead time (min)"
                        a={lp.medianLeadMin}
                        b={ifOnly?.medianLeadMin ?? null}
                        c={st.medianLeadMin}
                        fmt={(x) => f(x, 1)}
                      />
                      <Row3
                        label="Benign spike FP steps"
                        a={lp.falseAlertsOnBenign}
                        b={ifOnly?.falseAlertsOnBenign ?? null}
                        c={st.falseAlertsOnBenign}
                        fmt={(x) => (x == null ? "n/a" : String(x))}
                      />
                    </tbody>
                  </table>
                  </div>
                </Card>
                <Card title="Root cause and forecast validation">
                  <dl className="grid grid-cols-[1fr_auto] gap-y-1.5 text-sm">
                    <dt>Root-cause top-1 accuracy (at onset)</dt>
                    <dd className="tabnum font-medium">{pctf(res.aggregate.rootTop1, 0)}</dd>
                    <dt>Root-cause top-3 accuracy</dt>
                    <dd className="tabnum font-medium">{pctf(res.aggregate.rootTop3, 0)}</dd>
                    <dt>Failure-type classification at onset</dt>
                    <dd className="tabnum font-medium">{pctf(res.aggregate.typeAccuracy, 0)}</dd>
                    <dt>Alert reduction via correlation (anomalies → incidents)</dt>
                    <dd className="tabnum font-medium">{pctf(res.aggregate.alertReduction, 0)}</dd>
                  </dl>
                  <h3 className="mt-5 border-t border-line pt-4 text-sm font-semibold">Threshold crossing</h3>
                  <div className="my-3 space-y-2 text-xs">
                    <p>{res.aggregate.forecast.hits} observed crossings of {res.aggregate.forecast.issued} claimed crossings</p>
                    {res.aggregate.forecast.issued > 0 && (
                      <Bar value={res.aggregate.forecast.hits / res.aggregate.forecast.issued}
                        color="var(--accent)" label="Share of claimed crossings observed" />
                    )}
                  </div>
                  <dl className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-1.5 text-sm">
                    <dt>Forecasts claiming crossing within horizon</dt>
                    <dd className="tabnum">{res.aggregate.forecast.issued}</dd>
                    <dt>…that actually crossed (+1 window)</dt>
                    <dd className="tabnum font-medium">
                      {res.aggregate.forecast.hits} ({pctf(res.aggregate.forecast.hitRate, 0)})
                    </dd>
                    <dt>Mean |actual − earliest ETA|</dt>
                    <dd className="tabnum">{fmtMin(res.aggregate.forecast.maeMin)}</dd>
                    <dt>Forecast interval empirical coverage</dt>
                    <dd className="tabnum">{pctf(res.aggregate.forecast.intervalCoverage, 0)}</dd>
                  </dl>
                  <h3 className="mt-5 border-t border-line pt-4 text-sm font-semibold">Probability calibration</h3>
                  <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-2 gap-y-1.5 text-sm">
                    <dt>Brier score ({cal?.protocol ?? "LOSO"})</dt>
                    <dd className="tabnum font-medium">{f(cal?.brierScore, 4)}</dd>
                    <dt>Pre-onset Brier / ECE / PR-AUC</dt>
                    <dd className="tabnum font-medium">
                      {f(cal?.preOnsetBrierScore, 4)} / {f(cal?.preOnsetEce, 4)} / {f(cal?.preOnsetPrAuc, 4)} (
                      {cal?.preOnsetWindows ?? 0} win)
                    </dd>
                    <dt>Expected Calibration Error (ECE, 10 bins)</dt>
                    <dd className="tabnum font-medium">{f(cal?.ece, 4)}</dd>
                    <dt>PR-AUC (calibrated failure probability)</dt>
                    <dd className="tabnum font-medium">{f(cal?.prAuc, 4)}</dd>
                    <dt>Evaluated windows (out-of-scenario)</dt>
                    <dd className="tabnum">{cal?.evaluatedWindows ?? 0}</dd>
                  </dl>
                </Card>
              </div>
            </>
            <>
              {" "}
              {!res.loghub?.length && <Empty title="No LogHub results" />}
              {res.loghub && res.loghub.length > 0 && (
                <Card
                  title="Real-world LogHub validation (HDFS, BGL, OpenStack)"
                  subtitle="Chronological split: 50% train / 20% validation (Platt calibration) / 30% strictly held-out test"
                >
                  <div className="space-y-4">
                    {res.loghub.map((lh) => (
                      <div key={lh.id} className="rounded border border-line bg-panel2 p-3 text-sm">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <b>{lh.name}</b>
                            <span
                              className={`rounded px-1.5 py-0.5 text-xs font-medium ${lh.synthetic ? "border border-amber-500/40 bg-amber-500/10 text-amber-300" : "border border-emerald-500/40 bg-emerald-500/10 text-emerald-300"}`}
                            >
                              {lh.synthetic ? "Synthetic Fallback" : "Authentic LogHub"}
                            </span>
                          </div>
                          <span className="tabnum text-xs text-mute">
                            {lh.parsedRecords.toLocaleString()} events · split {lh.split.trainWindows}/{lh.split.valWindows}/
                            {lh.split.testWindows} windows · Brier {f(lh.probabilityCalibration.brierScore, 4)} · ECE{" "}
                            {f(lh.probabilityCalibration.ece, 4)} · PR-AUC {f(lh.probabilityCalibration.prAuc, 4)}
                            {lh.rootCauseAccuracy != null ? ` · Root-cause top-1 ${pctf(lh.rootCauseAccuracy, 0)}` : ""}
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-mute">
                          Source: {lh.sourceDetail}
                          {!lh.probabilityCalibration.calibrated && lh.probabilityCalibration.suppressionReason
                            ? ` · Calibration suppressed: ${lh.probabilityCalibration.suppressionReason}`
                            : ""}
                        </p>
                        <div className="mt-2 overflow-x-auto">
                          <table className="w-full text-left text-xs">
                            <thead className="text-mute">
                              <tr>
                                <th>Detector</th>
                                <th>Precision</th>
                                <th>Recall</th>
                                <th>F1</th>
                                <th>FPR</th>
                                <th>Lead (min)</th>
                                <th>TP/FP/FN/TN</th>
                              </tr>
                            </thead>
                            <tbody>
                              {lh.detectors.map((d) => (
                                <tr key={d.detector} className="border-t border-line">
                                  <td className="py-1 font-medium">{d.label}</td>
                                  <td className="tabnum">{f(d.precision)}</td>
                                  <td className="tabnum">{f(d.recall)}</td>
                                  <td className="tabnum font-semibold text-accent">{f(d.f1)}</td>
                                  <td className="tabnum">{f(d.fpr)}</td>
                                  <td className="tabnum">{f(d.meanLeadMin, 1)}</td>
                                  <td className="tabnum">
                                    {d.tp}/{d.fp}/{d.fn}/{d.tn}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        <ul className="mt-2 list-disc pl-5 text-xs text-mute">
                          {lh.limitations.map((l) => (
                            <li key={l}>{l}</li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </Card>
              )}
            </>
            <>
              {" "}
              <Card title="Per-scenario results">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[1000px] text-left text-sm">
                    <thead className="text-xs uppercase text-mute">
                      <tr>
                        <th className="py-1">Scenario</th>
                        <th>Truth root cause</th>
                        <th>Detected top cause (at onset)</th>
                        <th>Anomaly lead</th>
                        <th>Warning lead</th>
                        <th>Forecast lead</th>
                        <th>Static lead</th>
                        <th>FP steps LP/static</th>
                        <th>Anomalies → incidents</th>
                      </tr>
                    </thead>
                    <tbody>
                      {res.scenarios.map((s) => (
                        <tr key={s.scenarioId} className="border-t border-line align-top">
                          <td className="py-1 font-medium">{s.name}</td>
                          <td>{s.rootCause ?? "— (benign)"}</td>
                          <td>
                            {s.hasIncident ? (
                              <>
                                {s.topService ?? "none"}{" "}
                                <span className={s.rootTop1AtOnset ? "text-emerald-300" : "text-red-300"}>
                                  {s.rootTop1AtOnset ? "✓ top-1" : s.rootTop3AtOnset ? "top-3" : "✗"}
                                </span>
                                <div className="text-xs text-mute">{s.topType?.replace(/_/g, " ")}</div>
                              </>
                            ) : s.maxRiskInBenign != null ? (
                              <span className="text-emerald-300">no escalation (max incident risk {s.maxRiskInBenign})</span>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td className="tabnum">{fmtMin(s.detectionLeadMin)}</td>
                          <td className="tabnum">{fmtMin(s.logpulse.leadMin)}</td>
                          <td className="tabnum">{fmtMin(s.forecastLeadMin)}</td>
                          <td className="tabnum">{fmtMin(s.staticBaseline.leadMin)}</td>
                          <td className="tabnum">
                            {s.logpulse.falseAlertSteps}/{s.staticBaseline.falseAlertSteps}
                          </td>
                          <td className="tabnum">
                            {s.rawAnomalies} → {s.incidents}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            </>
            <>
              {" "}
              <Card title="Evaluation protocol, assumptions & limitations">
                <ul className="list-disc space-y-1 pl-5 text-sm text-mute">
                  {res.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              </Card>
            </>
          </Sections>{" "}
        </>
      )}
    </div>
  );
}
