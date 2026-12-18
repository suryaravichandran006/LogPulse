"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Pause, Play, RotateCcw } from "lucide-react";
import { useApp } from "@/components/AppProvider";
import { RiskTimelineChart } from "@/components/charts";
import { RecCard } from "@/components/common";
import {
  Btn,
  Card,
  Disclosure,
  Empty,
  PageHeader,
  RiskBadge,
  SeverityBadge,
  api,
  fmtDT,
  fmtMin,
  fmtTime,
  inputCls,
} from "@/components/ui";

interface Score {
  available: boolean;
  reason?: string;
  truth?: {
    label: string;
    hasIncident: boolean;
    benign: boolean;
    rootCauseService: string | null;
    rootCauseType: string | null;
    warningStartMs: number | null;
    onsetMs: number | null;
    recoveryEndMs: number | null;
  };
  measured?: {
    firstAnomalyMs: number | null;
    firstWarningMs: number | null;
    firstForecastMs: number | null;
    detectionLeadMin: number | null;
    warningLeadMin: number | null;
    forecastLeadMin: number | null;
    onsetReached: boolean;
    warnedBeforeOnset: boolean | null;
    rootCauseIdentifiedAtWarning: boolean | null;
    falseAlarmBeforeLabelledWarning: boolean;
  };
}

export default function Replay() {
  const { analysis: a, datasets, datasetId, setDatasetId, setAsOf, setReplayActive, replayActive, loading, url } = useApp();
  const [playing, setPlaying] = useState(false);
  const [seek, setSeek] = useState<{ from: number; to: number } | null>(null);
  const [speed, setSpeed] = useState(1);
  const [result, setResult] = useState<{ request: string; score: Score } | null>(null);
  const request = url("replay/score");
  const score = replayActive && result?.request === request ? result.score : null;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!a || !replayActive) return;
    const abort = new AbortController();
    api<Score>(request, { signal: abort.signal })
      .then((score) => {
        if (!abort.signal.aborted) setResult({ request, score });
      })
      .catch(() => {
        if (!abort.signal.aborted)
          setResult({ request, score: { available: false, reason: "Scoring unavailable for this cutoff." } });
      });
    return () => abort.abort();
  }, [a, request, replayActive]);
  // Cutoffs are snapped to completed windows. A fixed minute can round back to the same cutoff.
  const stepMs = a?.riskTimeline.length ? Math.max(1, a.riskTimeline[0].ts - a.rangeStart) : 300000;
  useEffect(() => {
    if (!playing || !a || loading) return;
    if (a.asOfMs >= a.rangeEnd) {
      timer.current = setTimeout(() => setPlaying(false), 0);
      return () => {
        if (timer.current) clearTimeout(timer.current);
      };
    }
    timer.current = setTimeout(() => setAsOf(Math.min(a.rangeEnd, a.asOfMs + stepMs)), 800 / speed);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [playing, a, loading, speed, stepMs, setAsOf]);
  if (!a) return <Empty title="No analysis available" />;
  const firstWindow = Math.min(a.rangeEnd, a.rangeStart + stepMs);
  const previousWindow = a.riskTimeline.at(-2)?.ts ?? firstWindow;
  const activate = (ms: number | "end") => {
    setReplayActive(true);
    setAsOf(ms === "end" ? ms : Math.min(a.rangeEnd, Math.max(firstWindow, ms)));
  };
  const seekPending = seek?.from === a.asOfMs && seek.to !== a.asOfMs;
  const top = [...a.incidents].sort((x, y) => y.riskScore - x.riskScore)[0];
  const cutoffEvents = a.activity.filter((event) => event.ts <= a.asOfMs);
  const currentEvents = cutoffEvents.filter((event) => event.ts > a.asOfMs - stepMs);
  const highestRisk = a.services
    .filter((service) => service.status !== "unknown" && ["high", "critical"].includes(service.risk.riskClass))
    .sort((x, y) => y.risk.score - x.risk.score);
  const nextForecast = a.predictions.filter((p) => p.status === "forecast" && p.etaWindow)
    .sort((x, y) => x.etaWindow!.fromMs - y.etaWindow!.fromMs)[0];
  const m = score?.measured;
  const tr = score?.truth;
  return (
    <div className="space-y-4">
      <PageHeader title="Incident Replay" subtitle="Review what the agents knew at each point in time.">
        <select
          className={inputCls}
          value={datasetId}
          onChange={(e) => {
            setPlaying(false);
            setDatasetId(e.target.value);
            setReplayActive(false);
          }}
          aria-label="Replay scenario"
        >
          {datasets
            .filter((d) => d.kind === "demo")
            .map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          {datasets
            .filter((d) => d.kind === "upload")
            .map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
        </select>
      </PageHeader>

      <Card
        title="Replay controller"
        subtitle={a.baselineReady ? "Historical analysis · completed windows only" : "Learning baseline"}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Btn
            variant="primary"
            onClick={() => {
              if (!replayActive || a.asOfMs >= a.rangeEnd) activate(a.baselineEndMs - 30 * 60000);
              setReplayActive(true);
              setPlaying((p) => !p);
            }}
          >
            {playing ? (
              <>
                <Pause className="h-3.5 w-3.5" /> Pause
              </>
            ) : (
              <>
                <Play className="h-3.5 w-3.5" /> Play
              </>
            )}
          </Btn>
          <Btn
            onClick={() => {
              setPlaying(false);
              activate(firstWindow);
            }}
          >
            <RotateCcw className="h-3.5 w-3.5" /> Reset
          </Btn>
          {[-1, 1].map((step) => (
            <Btn
              key={step}
              disabled={loading || (step === 1 ? a.asOfMs >= a.rangeEnd : a.asOfMs <= firstWindow)}
              onClick={() => {
                setPlaying(false);
                activate(step === 1 ? a.asOfMs + stepMs : previousWindow);
              }}
            >
              {step === 1 ? "Next window" : "Previous window"}
            </Btn>
          ))}
          <Btn
            onClick={() => {
              setPlaying(false);
              setReplayActive(false);
              setAsOf("end");
            }}
          >
            End of dataset
          </Btn>
          <label className="flex items-center gap-1 text-sm">
            Speed{" "}
            <select className={inputCls} value={speed} onChange={(e) => setSpeed(+e.target.value)}>
              {[0.5, 1, 2, 4, 8].map((s) => (
                <option key={s} value={s}>
                  {s}×
                </option>
              ))}
            </select>
          </label>
          <span className="tabnum ml-auto text-[13px]">
            Analysis time <b>{fmtDT(a.asOfMs)}</b>
          </span>
        </div>
        <input
          type="range"
          className="mt-3 w-full"
          min={firstWindow}
          max={a.rangeEnd}
          step={stepMs}
          value={seekPending && loading ? seek.to : a.asOfMs}
          aria-valuetext={fmtDT(seekPending && loading ? seek.to : a.asOfMs)}
          onChange={(e) => {
            setPlaying(false);
            setSeek({ from: a.asOfMs, to: +e.target.value });
            activate(+e.target.value);
          }}
          aria-label="Replay time scrubber"
        />
        {loading && <p className="text-xs text-mute" role="status">Loading cutoff. Panels still show {fmtDT(a.asOfMs)}.</p>}
        <div className="tabnum flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs text-mute">
          <span>{fmtTime(a.rangeStart)}</span>
          <span>baseline ends {fmtTime(a.baselineEndMs)}</span>
          <span>{fmtTime(a.rangeEnd)}</span>
        </div>
        {!a.baselineReady && (
          <p className="mt-2 text-sm text-amber-300">
            Learning baseline… no anomalies or risk are reported until the baseline period completes (system is “unknown”,
            not “healthy”).
          </p>
        )}
      </Card>
      <section aria-label="Current cutoff briefing" className="grid gap-4 rounded-xl border border-line bg-panel p-4 sm:grid-cols-3">
        <div><h2 className="font-semibold">What changed</h2><p className="mt-1 text-sm text-mute">{currentEvents.length ? currentEvents.at(-1)?.title : "No recorded activity in this analysis window."}</p></div>
        <div><h2 className="font-semibold">Elevated service risk</h2><p className="mt-1 text-sm text-mute">{highestRisk.length ? highestRisk.slice(0, 3).map((service) => service.label).join(", ") : a.baselineReady ? "No high or critical service risk at this cutoff." : "Not evaluated while learning baseline."}</p></div>
        <div><h2 className="font-semibold">Next estimated crossing</h2><p className="mt-1 text-sm text-mute">{nextForecast?.etaWindow ? `${nextForecast.category} · ${nextForecast.service} · ${fmtTime(nextForecast.etaWindow.fromMs)}–${fmtTime(nextForecast.etaWindow.toMs)} UTC` : "No threshold crossing estimate at this cutoff."}</p></div>
      </section>
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Emerging risk" subtitle="System risk using only data available at each step" className="xl:col-span-2">
          <RiskTimelineChart
            data={a.riskTimeline
              .filter((r) => Object.keys(r.perService).length > 0)
              .map((r) => ({ ts: r.ts, system: r.system }))}
            asOf={a.asOfMs}
            high={a.system.thresholds?.high ?? 50}
            critical={a.system.thresholds?.critical ?? 75}
            forecast={
              top?.predictedWindow
                ? { from: top.predictedWindow.fromMs, to: top.predictedWindow.toMs, label: "forecast window" }
                : null
            }
          />
          <div className="mt-2 grid gap-2 text-sm sm:grid-cols-3">
            <div className="rounded border border-line p-2">
              <div className="text-mute">Anomalies detected so far</div>
              <b className="tabnum text-base">{a.anomalies.filter((x) => x.severity !== "info").length}</b>
            </div>
            <div className="rounded border border-line p-2">
              <div className="text-mute">Correlated incidents</div>
              <b className="tabnum text-base">{a.incidents.length}</b>
            </div>
            <div className="rounded border border-line p-2">
              <div className="text-mute">Highest incident risk</div>
              <b className="tabnum text-base">{top ? top.riskScore : "—"}</b>
            </div>
          </div>
        </Card>
        <Card title="Prediction scoring" subtitle="At the current cutoff">
          {!score && (
            <p className="text-sm text-mute">
              {replayActive ? "Scoring this cutoff…" : "Press Play or move the scrubber to score the replay."}
            </p>
          )}
          {score && !score.available && <p className="text-sm text-mute">{score.reason}</p>}
          {score?.available && tr && m && (
            <div className="space-y-1.5 text-sm">
              <Disclosure>
                Ground truth is shown for <b>evaluation only</b>; it is never visible to the agents.
              </Disclosure>
              <p>
                <b>Scenario:</b> {tr.label}
              </p>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                <dt className="text-mute">First anomaly detected</dt>
                <dd className="tabnum">{m.firstAnomalyMs ? fmtTime(m.firstAnomalyMs) : "not yet"}</dd>
                <dt className="text-mute">First actionable warning</dt>
                <dd className="tabnum">{m.firstWarningMs ? fmtTime(m.firstWarningMs) : "not yet"}</dd>
                <dt className="text-mute">First forecast warning</dt>
                <dd className="tabnum">{m.firstForecastMs ? fmtTime(m.firstForecastMs) : "not yet"}</dd>
                <dt className="text-mute">Incident onset</dt>
                <dd className="tabnum">
                  {tr.hasIncident ? (m.onsetReached ? fmtTime(tr.onsetMs) : "not reached yet") : "none (benign scenario)"}
                </dd>
                {tr.hasIncident && (
                  <>
                    <dt className="text-mute">Detection lead time</dt>
                    <dd>{fmtMin(m.detectionLeadMin)}</dd>
                    <dt className="text-mute">Warning lead time</dt>
                    <dd>
                      {fmtMin(m.warningLeadMin)}{" "}
                      {m.warnedBeforeOnset === true && <span className="text-emerald-300">(warned before onset)</span>}
                      {m.warnedBeforeOnset === false && <span className="text-amber-300">(after onset)</span>}
                    </dd>
                    <dt className="text-mute">Forecast lead time</dt>
                    <dd>{fmtMin(m.forecastLeadMin)}</dd>
                    <dt className="text-mute">Root cause at warning</dt>
                    <dd>
                      {m.rootCauseIdentifiedAtWarning == null
                        ? "n/a"
                        : m.rootCauseIdentifiedAtWarning
                          ? `correct (${tr.rootCauseService})`
                          : "incorrect"}
                    </dd>
                  </>
                )}
                {tr.benign && (
                  <>
                    <dt className="text-mute">False escalation</dt>
                    <dd>
                      {m.firstWarningMs ? (
                        <span className="text-red-300">Yes</span>
                      ) : (
                        <span className="text-emerald-300">None — benign surge not escalated</span>
                      )}
                    </dd>
                  </>
                )}
              </dl>
              {m.falseAlarmBeforeLabelledWarning && (
                <p className="text-amber-300">
                  The first warning preceded the labelled early-warning period (false-alarm candidate).
                </p>
              )}
              <p className="text-xs text-mute">
                Lead time = onset − time of first detection/warning, in analysis-window resolution.
              </p>
            </div>
          )}
        </Card>
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="What the system knows now" subtitle="Incidents, hypotheses and preventive actions at this timestamp">
          {a.incidents.length === 0 && (
            <Empty
              title={a.benign.length ? "Benign surge explained — no incident" : a.baselineReady ? "No correlated incident at this cutoff" : "Learning baseline"}
              hint={a.benign[0]?.explanation}
            />
          )}
          {a.incidents.slice(0, 2).map((i) => (
            <div key={i.id} className="mb-3 space-y-1 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Link className="font-semibold text-accent" href={`/incidents/${i.id}`}>
                  {i.id}
                </Link>
                <SeverityBadge sev={i.severity} />
                <RiskBadge cls={i.riskClass} score={i.riskScore} />
              </div>
              <p>{i.summary}</p>
              <p className="text-mute">
                Hypotheses:{" "}
                {i.hypotheses
                  .slice(0, 3)
                  .map((h) => `${h.service} (${h.score})`)
                  .join(" · ")}
              </p>
              {a.recommendations
                .filter((r) => r.incidentId === i.id)
                .slice(0, 1)
                .map((r) => (
                  <RecCard key={r.id} rec={r} />
                ))}
            </div>
          ))}
        </Card>
        <Card title="Event timeline up to now">
          <ul tabIndex={0} aria-label="Events through the selected cutoff" className="max-h-80 space-y-1 overflow-y-auto text-sm">
            {[...cutoffEvents]
              .reverse()
              .slice(0, 25)
              .map((e, i) => (
                <li key={i} className="grid grid-cols-[3rem_minmax(0,1fr)] gap-x-2 border-b border-line pb-2 last:border-0">
                  <span className="tabnum w-11 shrink-0 text-mute">{fmtTime(e.ts)}</span>
                  <span className="text-xs text-accent">{e.kind.replace(/_/g, " ")}</span>
                  <span className="col-start-2">
                    <b>{e.service}</b> — {e.title}
                  </span>
                </li>
              ))}
            {!a.activity.length && <li className="text-mute">No notable events yet.</li>}
          </ul>
        </Card>
      </div>
    </div>
  );
}
