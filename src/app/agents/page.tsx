"use client";
import { RefreshCw } from "lucide-react";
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
      <div className="space-y-3">
        {a.agents.map((g, i) => (
          <details className="agent surface" key={g.id}>
            <summary>
              <span className="text-mute">0{i + 1}</span>
              <b>{g.agent}</b>
              <span className={TONE[g.status]}>{g.status}</span>
              <span>
                {g.inputCount.toLocaleString()} {g.inputLabel} → {g.outputCount} {g.outputLabel}
              </span>
              <span className="duration">{g.durationMs} ms</span>
            </summary>
            <Card
              className="h-full flex-1"
              title={
                <span className="flex items-center gap-2">
                  {i + 1}. {g.agent}
                  <span className={cx("rounded border px-1.5 text-xs font-medium", TONE[g.status])}>{g.status}</span>
                </span>
              }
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
                          → {m.to}: {m.summary}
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
              </div>
            </Card>
          </details>
        ))}
      </div>
      <details className="fold">
        <summary>How the pipeline works</summary>
        <Card title="Orchestration notes">
          <ul className="list-disc pl-5 text-sm text-mute">
            <li>
              Execution order: Log Intelligence → Correlation &amp; Root Cause → Predictive Risk → Remediation → Advisor.
              Each stage depends on the previous stage&apos;s output, so there is no unsafe parallelism.
            </li>
            <li>
              Failed agents are retried once; dependent agents are skipped and the run is marked <i>partial</i> with the
              successful outputs preserved.
            </li>
            <li>
              Bounded execution: no autonomous loops; each agent runs once per analysis time. Replay requests are cancelled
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
