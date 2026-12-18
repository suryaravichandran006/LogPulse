"use client";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { FactorBars, ForecastChart, RiskTimelineChart } from "@/components/charts";
import { EvidenceChip } from "@/components/common";
import {
  Btn,
  Card,
  Disclosure,
  Empty,
  HealthBadge,
  PageHeader,
  RiskBadge,
  fmtTime,
  inputCls,
  pctf,
} from "@/components/ui";

export default function Predictive() {
  const { analysis: a, horizon, setHorizon, url } = useApp();
  const [forecast, setForecast] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const [cmp, setCmp] = useState<string[]>([]);
  useEffect(() => {
    const s = new URLSearchParams(window.location.search).get("service");
    if (!s) return;
    const t = setTimeout(() => setSel(s), 0);
    return () => clearTimeout(t);
  }, []);
  const ranked = useMemo(() => [...(a?.services ?? [])].sort((x, y) => y.risk.score - x.risk.score), [a]);
  if (!a) return <Empty title="No analysis available" />;
  const cur = a.services.find((s) => s.service === (sel ?? ranked[0]?.service)) ?? ranked[0];
  const preds = a.predictions.filter((p) => p.service === cur?.service);
  const selected =
    preds.find((p) => p.id === forecast) ??
    preds.filter((p) => p.status === "forecast" && p.etaWindow)
      .sort((x, y) => Number(y.withinHorizon) - Number(x.withinHorizon) || x.etaWindow!.fromMs - y.etaWindow!.fromMs)[0] ??
    preds.find((p) => p.status === "threshold_crossed") ??
    preds[0];
  const eff = horizon ?? 30;
  const compSet = cmp.length ? cmp : cur ? [cur.service] : [];
  const lines = compSet.map((s) => ({ key: s, label: s }));
  const data = a.riskTimeline.map((r) => ({ ts: r.ts, system: r.system, ...r.perService }));
  return (
    <div className="space-y-4">
      <PageHeader title="Predictive Intelligence" subtitle="Compare service risk and inspect threshold estimates.">
        <span className="text-xs text-mute">Forecast horizon</span>
        {[5, 15, 30, 60].map((h) => (
          <Btn key={h} variant={eff === h ? "primary" : "default"} onClick={() => setHorizon(h)}>
            {h} min
          </Btn>
        ))}
        <a className="export" href={url("export", { type: "predictions" })}>
          Export CSV
        </a>
      </PageHeader>

      {!a.baselineReady && (
        <Disclosure tone="warn">
          Insufficient data: baseline learning is incomplete, so no risk or forecast is produced.
        </Disclosure>
      )}
      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(228px,0.38fr)]">
      <Card
        title={cur ? `${cur.label} forecast` : "Service forecast"}
        subtitle="Threshold-crossing estimates from robust trend extrapolation. Reaching a threshold is not the same as an outage."
      >
        {preds.length ? (
          <div className="space-y-4">
            <div className="switches">
              {preds.map((p) => (
                <button key={p.id} aria-pressed={p.id === selected.id} onClick={() => setForecast(p.id)}>
                  {p.category} · {p.status.replaceAll("_", " ")}
                </button>
              ))}
            </div>
            {[selected].map((p) => (
              <div key={p.id} className="rounded border border-line bg-panel2 p-2.5 text-sm">
                <div className="flex items-center justify-between">
                  <h3 className="font-semibold">{p.category}</h3>
                  <span
                    className={
                      p.status === "forecast"
                        ? "text-violet-300"
                        : p.status === "threshold_crossed"
                          ? "text-red-300"
                          : "text-amber-300"
                    }
                  >
                    {p.status.replace(/_/g, " ")}
                  </span>
                </div>
                <dl className="my-4 grid gap-3 border-y border-line py-3 sm:grid-cols-3">
                  {[
                    ["Current", p.current?.toFixed(2) ?? "Unavailable"],
                    ["Threshold", p.threshold ?? "Unavailable"],
                    ["Crossing window (UTC)", p.etaWindow ? `${fmtTime(p.etaWindow.fromMs)}–${fmtTime(p.etaWindow.toMs)}` : "Not estimated"],
                    ["Metric", p.metric.replaceAll("_", " ")],
                    ["Forecast horizon", `${p.horizonMinutes} min`],
                    ["Data sufficiency", p.dataSufficiency],
                  ].map(([k, v]) => <div key={k}><dt className="text-xs text-mute">{k}</dt><dd className="font-medium">{v}</dd></div>)}
                </dl>
                {p.status === "forecast" || p.status === "threshold_crossed" ? (
                  <ForecastChart
                    series={p.series}
                    projection={p.projection}
                    threshold={p.threshold}
                    label={p.metric.replace(/_/g, " ")}
                    asOf={a.asOfMs}
                    height={260}
                  />
                ) : (
                  <p className="my-2 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-amber-200">
                    Estimate suppressed: {p.uncertainty}
                  </p>
                )}
                <p>
                  {p.status === "forecast" && p.etaWindow ? (
                    <>
                      Estimated window{" "}
                      <b>
                        {fmtTime(p.etaWindow.fromMs)}–{fmtTime(p.etaWindow.toMs)} UTC
                      </b>{" "}
                      (
                      {p.withinHorizon
                        ? `within the ${p.horizonMinutes}-min horizon`
                        : `beyond the ${p.horizonMinutes}-min horizon`}
                      )
                    </>
                  ) : null}
                </p>
                <p className="text-mute">{p.uncertainty}</p>
                <p className="mt-1 text-xs text-mute">
                  Method: {p.method}.
                </p>
                <ul className="mt-1 list-disc pl-4 text-xs text-mute">
                  {p.contributingFactors.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
                <div className="mt-1 flex flex-wrap gap-1">
                  <Link className="export" href="/replay">Inspect in replay</Link>
                  {p.evidenceIds.slice(0, 4).map((e) => (
                    <EvidenceChip key={e} id={e} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <Empty
            title="No forecast for this service"
            hint="Forecasts are produced only when a metric is trending toward its limit with enough contiguous, stable data."
          />
        )}
      </Card>
        <Card title="Service selector" subtitle="Risk-ranked · compare up to four services">
          <ul className="max-h-64 divide-y divide-line overflow-auto lg:max-h-[520px]">
            {ranked.map((s) => (
              <li key={s.service} className="flex min-w-0 items-center gap-2 px-1 py-1">
                <button
                  type="button"
                  onClick={() => setSel(s.service)}
                  aria-pressed={cur?.service === s.service}
                  className={`flex min-h-10 min-w-0 flex-1 flex-wrap items-center justify-between gap-1 rounded px-2 text-left text-sm hover:bg-panel2 ${cur?.service === s.service ? "bg-accent/10 font-semibold text-accent" : ""}`}
                >
                  <span>{s.label}</span>
                  {s.status === "unknown" ? <HealthBadge status="unknown" /> : <RiskBadge cls={s.risk.riskClass} score={s.risk.score} />}
                </button>
                <label className="grid min-h-10 min-w-9 shrink-0 place-items-center" title={`Compare ${s.label}`}>
                  <input type="checkbox" aria-label={`Compare ${s.label}`} checked={cmp.includes(s.service)}
                    disabled={cmp.length >= 4 && !cmp.includes(s.service)}
                    onChange={(e) => setCmp((c) => e.target.checked ? [...c, s.service] : c.filter((x) => x !== s.service))}
                  />
                </label>
              </li>
            ))}
          </ul>
        </Card>
      </div>
      <div className="space-y-4">
          {cur && !cmp.length && (
            <div className="grid gap-3 sm:grid-cols-3">
              {[
                ["Risk score", cur.status === "unknown" ? "Unavailable" : cur.risk.score.toFixed(0) + " / 100"],
                [
                  "Calibrated probability",
                  cur.risk.failureProbability == null ? "Unavailable" : pctf(cur.risk.failureProbability),
                ],
                ["Data sufficiency", cur.risk.dataSufficiency],
              ].map(([label, value]) => (
                <div className="surface p-4" key={label}>
                  <div className="text-xs text-mute">{label}</div>
                  <b className="text-lg capitalize">{value}</b>
                  {label === "Risk score" && <p className="mt-1 text-xs text-mute">Heuristic; not a probability.</p>}
                  {label === "Calibrated probability" && (
                    <p className="mt-1 text-xs text-mute">
                      Incident within {eff} min, not certainty of outage.
                      {cur.risk.probabilityCalibration?.trainedOn ? ` Calibration: ${cur.risk.probabilityCalibration.trainedOn}.` : ""}
                      {cur.risk.probabilityCalibration?.suppressionReason ? ` ${cur.risk.probabilityCalibration.suppressionReason}.` : ""}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
          <Card
            title={`Risk trend${cmp.length ? " — " + cmp.join(", ") : ` — ${cur?.label}`}`}
            subtitle="Observed risk at each completed window (computed from data available at that time). Forecast estimates are shown below."
          >
            <RiskTimelineChart
              data={data}
              asOf={a.asOfMs}
              high={a.system.thresholds?.high ?? 50}
              critical={a.system.thresholds?.critical ?? 75}
              lines={lines}
              height={230}
            />
          </Card>
          {cur && (
            <details className="fold">
              <summary>Why this prediction? · {cur.label}</summary>
              <Card
                title={`Why ${cur.label} scored ${cur.risk.score.toFixed(1)} (${cur.risk.riskClass})`}
                subtitle={`Evidence strength ${cur.risk.evidenceStrength}/100 · calibrated P(incident) ${cur.risk.failureProbability != null ? pctf(cur.risk.failureProbability, 1) : "n/a"} · sufficiency: ${cur.risk.dataSufficiency}`}
              >
                {cur.risk.factors.length ? (
                  <FactorBars factors={cur.risk.factors} />
                ) : (
                  <Empty title="No risk estimate" hint={cur.risk.notes.join(" ")} />
                )}
                {cur.risk.notes.length > 0 && cur.risk.factors.length > 0 && (
                  <ul className="mt-2 list-disc pl-5 text-xs text-amber-300">
                    {cur.risk.notes.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                  </ul>
                )}
                <div className="mt-2 grid gap-1 text-xs text-mute sm:grid-cols-2">
                  <div>
                    SLO availability proxy: <b className="text-ink">{cur.slo.availability ?? "n/a"}%</b> (target{" "}
                    {cur.slo.availabilityTarget}%) · remaining budget:{" "}
                    <b className="text-ink">{cur.slo.errorBudgetRemainingPct ?? "n/a"}%</b>
                  </div>
                  <div>
                    Burn rates: 5m <b className="text-ink">{cur.slo.fastBurnRate5m ?? "n/a"}×</b> · 1h{" "}
                    <b className="text-ink">{cur.slo.slowBurnRate1h ?? "n/a"}×</b> ({cur.slo.burnAlert.replace("_", " ")})
                  </div>
                  <div>
                    Business impact score: <b className="text-ink">{cur.businessImpact?.impactScore ?? "n/a"}/100</b> (
                    {cur.businessImpact?.dependentCount ?? 0} transitive dependents)
                  </div>
                  <div>
                    ML calibration: <b className="text-ink">{cur.risk.probabilityCalibration?.modelVersion ?? "n/a"}</b> ·
                    Brier {cur.risk.probabilityCalibration?.brierScore ?? "n/a"} · ECE{" "}
                    {cur.risk.probabilityCalibration?.ece ?? "n/a"}
                    {cur.risk.probabilityCalibration &&
                    !cur.risk.probabilityCalibration.calibrated &&
                    cur.risk.probabilityCalibration.suppressionReason
                      ? ` · suppressed (${cur.risk.probabilityCalibration.suppressionReason})`
                      : ""}
                  </div>
                </div>
              </Card>
            </details>
          )}
      </div>
      <Card title="All current forecasts & predicted incident categories">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[800px] text-left text-sm">
            <thead className="text-xs uppercase tracking-wide text-mute">
              <tr>
                <th className="py-1">Service</th>
                <th>Category</th>
                <th>Status</th>
                <th>Risk</th>
                <th>Est. window (UTC)</th>
                <th>Within {eff} min</th>
                <th>Sufficiency</th>
              </tr>
            </thead>
            <tbody>
              {a.predictions.map((p) => (
                <tr key={p.id} className="border-t border-line">
                  <td className="py-1">{p.service}</td>
                  <td>{p.category}</td>
                  <td>{p.status.replace(/_/g, " ")}</td>
                  <td>
                    <RiskBadge cls={p.riskClass} score={p.riskScore} />
                  </td>
                  <td className="tabnum">
                    {p.etaWindow ? `${fmtTime(p.etaWindow.fromMs)}–${fmtTime(p.etaWindow.toMs)}` : "—"}
                  </td>
                  <td>{p.withinHorizon ? "yes" : "no"}</td>
                  <td>{p.dataSufficiency}</td>
                </tr>
              ))}
              {!a.predictions.length && (
                <tr>
                  <td colSpan={7} className="py-3 text-center text-mute">
                    No forecasts at this analysis time.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
      <details className="fold">
        <summary>Forecast methodology</summary>
        <Card title="Forecast methodology">
          <ul className="list-disc space-y-1 pl-5 text-sm text-mute">
            <li>
              <b>Risk score</b> = Σ weight × factor (anomaly severity, deterioration trend, persistence, dependency impact,
              error/latency pressure, failure-signature similarity), normalised to 0–100. Weights are configurable
              illustrative starting values, not validated constants (Settings).
            </li>
            <li>
              <b>Forecast</b>: Theil-Sen robust slope over the trailing contiguous windows; ETA = (limit − current) / slope;
              the band uses residual conformal uncertainty intervals around the median pairwise trend. Estimates are
              suppressed if data is insufficient or the trend is not monotonic (consistency &lt; 70%).
            </li>
            <li>
              Limits: memory/disk ≥ 93%, pool ≥ 95%, CPU ≥ 95%, queue ≥ 3500, latency ≥ 2× SLO, error rate ≥ 15% (service
              SLOs are configurable). Shared with anomaly severity levels.
            </li>
            <li>
              <b>Calibrated failure probability</b>: trained via L2-regularized Logistic Regression + chronological Platt
              Scaling (distinct from the 0–100 heuristic risk score). Evaluates Brier score and ECE on held-out
              scenarios/splits.
            </li>
          </ul>
        </Card>
      </details>
    </div>
  );
}
