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
  const top = a.incidents[0];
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
        title="Playback"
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
              activate(a.rangeStart + 30 * 60000);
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
          value={a.asOfMs}
          onChange={(e) => {
            setPlaying(false);
            activate(+e.target.value);
          }}
          aria-label="Replay time scrubber"
        />
        <div className="tabnum flex justify-between text-xs text-mute">
          <span>{fmtTime(a.rangeStart)}</span>
          <span>baseline ends {fmtTime(a.baselineEndMs)}</span>
          {tr?.onsetMs && m?.onsetReached ? <span>incident onset (ground truth) {fmtTime(tr.onsetMs)}</span> : null}
          <span>{fmtTime(a.rangeEnd)}</span>
        </div>
        {!a.baselineReady && (
          <p className="mt-2 text-sm text-amber-300">
            Learning baseline… no anomalies or risk are reported until the baseline period completes (system is “unknown”,
            not “healthy”).
          </p>
        )}
      </Card>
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
              title={a.benign.length ? "Benign surge explained — no incident" : "Normal operating state"}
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
          <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
            {[...a.activity]
              .reverse()
              .slice(0, 25)
              .map((e, i) => (
                <li key={i} className="flex gap-2">
                  <span className="tabnum w-11 shrink-0 text-mute">{fmtTime(e.ts)}</span>
                  <span className="w-24 shrink-0 text-xs text-accent">{e.kind.replace(/_/g, " ")}</span>
                  <span>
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
