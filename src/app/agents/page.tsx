"use client";
import Link from "next/link";
import { useState } from "react";
import { Drawer } from "@/components/Drawer";
import { ArrowDownRight, ArrowRight, RefreshCw } from "lucide-react";
import { useApp } from "@/components/AppProvider";

import { Btn, Card, Empty, PageHeader, cx, fmtDT } from "@/components/ui";

const TONE: Record<string, string> = {
  completed: "text-emerald-300 border-emerald-500/40",
  running: "text-sky-300 border-sky-500/40",
  failed: "text-red-300 border-red-500/40",
  partial: "text-amber-300 border-amber-500/40",
  skipped: "text-slate-300 border-slate-500/40",
  pending: "text-slate-300 border-slate-500/40",
};

export default function Agents() {
  const { analysis: a, rerun, loading, role } = useApp();
  const [selection, setSelection] = useState<{ id: string; runId: string } | null>(null);
  const g = selection && selection.runId === a?.run.runId ? a.agents.find((stage) => stage.id === selection.id) : null;
  if (!a) return <Empty title="No analysis available" />;
  return (
    <div className="space-y-4">
      <PageHeader title="Agent Activity" subtitle="Inspect each stage, its evidence and handoffs.">
        <Btn variant="primary" disabled={loading || role === "viewer"} onClick={() => rerun()}>
          <RefreshCw className={cx("h-3.5 w-3.5", loading && "animate-spin")} /> Re-run analysis
        </Btn>
      </PageHeader>

      <details className="fold">
        <summary>
          Run <code>{a.run.runId}</code> · {a.run.status} · metadata & limitations
        </summary>
        <Card title="Run metadata">
          <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2 lg:grid-cols-3">
            {(
              [
                ["Run ID", a.run.runId],
                ["Dataset ID", a.run.datasetId],
                ["Algorithm version", a.run.algorithmVersion],
                ["Config version / hash", `${a.run.configVersion} / ${a.run.configHash}`],
                ["Analysed at (wall clock)", a.run.analyzedAt],
                ["Analysis time (data)", fmtDT(a.run.asOfMs)],
                ["Status", a.run.status],
                ["Input", a.run.inputSummary],
                ["Output", a.run.outputSummary],
              ] as [string, string][]
            ).map(([k, v]) => (
              <div key={k}>
                <dt className="text-mute">{k}</dt>
                <dd className="break-all">{v}</dd>
              </div>
            ))}
          </dl>
          {a.run.warnings.length > 0 && (
            <ul className="mt-2 list-disc pl-5 text-xs text-amber-300">
              {a.run.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          <ul className="mt-2 list-disc pl-5 text-xs text-mute">
            {a.run.limitations.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </Card>
      </details>
      <section aria-labelledby="agent-pipeline-title" className="space-y-3">
        <div>
          <h2 id="agent-pipeline-title" className="text-lg font-semibold">Analysis pipeline</h2>
          <p className="text-sm text-mute">Handoffs recorded for this run. Durations are measured server-side per stage, not end-to-end latency.</p>
        </div>
        <ol className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
          {a.agents.map((stage) => (
            <li key={stage.id} className="min-w-0">
              <button
                type="button"
                aria-haspopup="dialog"
                onClick={() => setSelection({ id: stage.id, runId: a.run.runId })}
                className="surface group flex h-full w-full flex-col gap-3 p-4 text-left hover:border-accent"
              >
                <span className="flex w-full flex-wrap items-center justify-between gap-2">
                  <span className={cx("rounded border px-1.5 py-0.5 text-xs capitalize", TONE[stage.status])}>{stage.status}</span>
                  <span className="tabnum text-xs text-mute">{stage.durationMs} ms</span>
                </span>
                <strong className="min-h-10 text-sm leading-snug">{stage.agent.replace(/ Agent$/, "")}</strong>
                <span className="grid gap-1 text-xs">
                  <span><span className="text-mute">In:</span> {stage.inputCount.toLocaleString()} {stage.inputLabel}</span>
                  <span><span className="text-mute">Out:</span> {stage.outputCount.toLocaleString()} {stage.outputLabel}</span>
                  <span><span className="text-mute">Evidence passed:</span> {stage.evidencePassed.toLocaleString()}</span>
                </span>
                <span className="mt-auto flex items-center gap-1 text-xs font-medium text-accent">Inspect stage <ArrowRight aria-hidden size={13} /></span>
              </button>
            </li>
          ))}
        </ol>
        {a.agents.some((stage) => stage.messagesOut?.length) ? (
          <ul className="divide-y divide-line rounded-xl border border-line bg-panel px-4" aria-label="Recorded stage handoffs">
            {a.agents.flatMap((stage) => (stage.messagesOut ?? []).map((message, index) => (
              <li key={stage.id + index} className="grid gap-1 py-3 sm:grid-cols-[minmax(16rem,1fr)_2fr] sm:gap-4">
                <div className="flex gap-2 text-xs font-medium"><ArrowDownRight size={15} className="shrink-0 text-accent" aria-hidden />{message.from.replace(/ Agent$/, "")} → {message.to.replace(/ Agent$/, "")}</div>
                <p className="text-xs text-mute">{message.summary}</p>
              </li>
            )))}
          </ul>
        ) : <p className="rounded-xl border border-line p-4 text-sm text-mute">No handoffs were recorded for this run.</p>}
      </section>
      {g && (
        <Drawer title={g.agent} onDismiss={() => setSelection(null)}>
          <Card
            title={<span className={cx("rounded border px-1.5 text-xs font-medium capitalize", TONE[g.status])}>{g.status}</span>}
            subtitle={`${g.durationMs} ms · ${g.retries} retr${g.retries === 1 ? "y" : "ies"}`}
          >
              <div className="space-y-1.5 text-sm">
                <p className="tabnum">
                  <b>{g.inputCount.toLocaleString()}</b> {g.inputLabel} → <b>{g.outputCount.toLocaleString()}</b>{" "}
                  {g.outputLabel}
                </p>
                <p className="text-mute">{g.summary}</p>
                <div>
                  <span className="text-xs text-mute">Algorithms</span>
                  <ul className="list-disc pl-4 text-xs">
                    {g.algorithms.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ul>
                </div>
                <div>
                  <span className="text-xs text-mute">Tool actions</span>
                  <div className="flex flex-wrap gap-1">
                    {g.tools.map((t) => (
                      <code key={t} className="rounded bg-panel2 px-1 text-xs">
                        {t}
                      </code>
                    ))}
                  </div>
                </div>
                <p className="text-xs">
                  Evidence items passed downstream: <b>{g.evidencePassed}</b>
                </p>
                {g.traceSpans && g.traceSpans.length > 0 && (
                  <div>
                    <span className="text-xs text-mute">Execution trace spans</span>
                    <ul className="mt-0.5 space-y-0.5 font-mono text-xs text-mute">
                      {g.traceSpans.map((sp, idx) => (
                        <li key={idx}>
                          {sp.span} ({sp.durationMs}ms): {sp.detail}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {g.messagesOut && g.messagesOut.length > 0 && (
                  <div>
                    <span className="text-xs text-mute">Structured handoffs</span>
                    <ul className="mt-0.5 space-y-0.5 text-xs text-sky-300">
                      {g.messagesOut.map((m, idx) => (
                        <li key={idx}>
                          {m.from} → {m.to} · {m.itemCount.toLocaleString()} items · {m.summary}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {g.warnings.map((w) => (
                  <p key={w} className="text-xs text-amber-300">
                    ⚠ {w}
                  </p>
                ))}
                {g.error && <p className="text-xs text-red-300">Error: {g.error}</p>}
                {g.agent === "Correlation & Root Cause Agent" && a.incidents.length > 0 && (
                  <div>
                    <h3 className="font-semibold">Incident candidates</h3>
                    <ul className="mt-1 space-y-1">
                      {a.incidents.map((incident) => (
                        <li key={incident.id}>
                          <Link className="text-accent underline" href={`/incidents/${encodeURIComponent(incident.id)}`}>{incident.id} · {incident.title}</Link>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
          </Card>
        </Drawer>
      )}
      <details className="fold">
        <summary>How the pipeline works</summary>
        <Card title="Orchestration notes">
          <ul className="list-disc pl-5 text-sm text-mute">
            <li>
              Execution order: Log Intelligence → Correlation &amp; Root Cause → Predictive Risk → Remediation → Advisor.
              The observed handoffs above summarize what this run recorded; they do not represent every dependency or shared input.
            </li>
            <li>
              Failed agents are retried once; dependent agents are skipped and the run is marked <i>partial</i> with the
              successful outputs preserved.
            </li>
            <li>
              Bounded execution: no autonomous loops; each stage is bounded to the selected analysis time. Replay requests are cancelled
              client-side when superseded.
            </li>
            <li>
              Advisor grounding: deterministic retrieval-and-template synthesis by default; when an external LLM provider is
              configured, inputs are redacted via org policies and prompt-injection defenses before sending, with automatic
              deterministic fallback on failure.
            </li>
          </ul>
        </Card>
      </details>
    </div>
  );
}
