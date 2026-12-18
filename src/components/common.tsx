"use client";
import { useState } from "react";
import { Drawer } from "./Drawer";
import Link from "next/link";
import { FileSearch } from "lucide-react";
import type { Incident, Recommendation } from "@/lib/engine/types";
import { useApp, type WorkflowRow } from "./AppProvider";
import { RiskBadge, SeverityBadge, cx, fmtTime, pctf } from "./ui";

export function EvidenceChip({ id, label }: { id: string; label?: string }) {
  const { openEvidence } = useApp();
  return (
    <button
      onClick={() => openEvidence(id)}
      className="inline-flex items-center gap-1 rounded border border-line bg-panel2 px-1.5 py-0.5 text-xs text-accent hover:border-accent"
      title={`Open evidence ${id}`}
    >
      <FileSearch className="h-3 w-3" aria-hidden /> {label ?? id.replace(/^ev-/, "").slice(0, 28)}
    </button>
  );
}

const PHASE: Record<string, string> = { emerging: "Emerging", predicted: "Predicted", detected: "Detected" };
export const WORKFLOW_LABEL: Record<string, string> = {
  investigating: "Investigating",
  mitigated: "Mitigated",
  resolved: "Resolved",
  dismissed: "Dismissed",
};
export const statusOf = (inc: Incident, wf?: WorkflowRow | null) =>
  wf && wf.status !== "auto" ? (WORKFLOW_LABEL[wf.status] ?? wf.status) : PHASE[inc.phase];

export function IncidentTable({
  incidents,
  workflow,
  limit,
}: {
  incidents: Incident[];
  workflow: Record<string, WorkflowRow>;
  limit?: number;
}) {
  const { analysis } = useApp();
  const [selected, setSelected] = useState("");
  const detail = incidents.find((i) => i.id === selected);
  const list = limit ? incidents.slice(0, limit) : incidents;
  return (
    <div className="overflow-x-auto">
      {detail && (
        <Drawer title={detail.id} onDismiss={() => setSelected("")}>
          <div className="space-y-4">
            <h3 className="text-xl font-semibold">{detail.title}</h3>
            <RiskBadge cls={detail.riskClass} score={detail.riskScore} />
            <p>{detail.summary}</p>
            <p>Services · {detail.affectedServices.join(", ")}</p>
            <p>Leading hypothesis · {detail.hypotheses[0]?.title ?? "Unavailable"}</p>
            <p>Owner · {workflow[detail.id]?.owner ?? "Unassigned"}</p>
            <div className="flex flex-wrap gap-2">
              {detail.hypotheses[0]?.supportingEvidence.slice(0, 3).map((id) => (
                <EvidenceChip key={id} id={id} />
              ))}
            </div>
            <Link className="action primary" href={"/incidents/" + detail.id}>
              Investigate incident
            </Link>
          </div>
        </Drawer>
      )}
      <table className="incident-list w-full min-w-[760px] text-left text-sm">
        <thead className="text-xs uppercase tracking-wide text-mute">
          <tr>
            <th className="py-1 pr-2">Incident</th>
            <th className="pr-2">Affected</th>
            <th className="pr-2">Severity</th>
            <th className="pr-2">Risk</th>
            <th className="pr-2">Evidence</th>
            <th className="pr-2">Forecast window</th>
            <th className="pr-2">Status</th>
            <th>Next action</th>
          </tr>
        </thead>
        <tbody>
          {list.map((i) => {
            const rec = analysis?.recommendations.find((r) => r.incidentId === i.id);
            return (
              <tr key={i.id} className="border-t border-line align-top">
                <td className="py-1.5 pr-2">
                  <Link href={`/incidents/${i.id}`} className="font-medium text-accent hover:underline">
                    {i.id}
                  </Link>
                  <button
                    onClick={() => setSelected(i.id)}
                    className="mt-1 block max-w-60 text-left text-sm hover:text-accent"
                    title="Preview incident"
                  >
                    {i.title}
                  </button>
                </td>
                <td className="pr-2 text-xs">
                  {i.affectedServices.slice(0, 3).join(", ")}
                  {i.affectedServices.length > 3 ? ` +${i.affectedServices.length - 3}` : ""}
                </td>
                <td className="pr-2">
                  <SeverityBadge sev={i.severity} />
                </td>
                <td className="pr-2">
                  <RiskBadge cls={i.riskClass} score={i.riskScore} />
                </td>
                <td className="pr-2 capitalize" title={i.evidenceStrength.notes.join(" ")}>
                  {i.evidenceStrength.label} <span className="text-mute">({i.evidenceStrength.index})</span>
                </td>
                <td className="tabnum pr-2 text-xs">
                  {i.predictedWindow ? (
                    `${fmtTime(i.predictedWindow.fromMs)}–${fmtTime(i.predictedWindow.toMs)} (${i.predictedWindow.metric.replace(/_/g, " ")})`
                  ) : (
                    <span className="text-mute">not estimable</span>
                  )}
                </td>
                <td className="pr-2">
                  {statusOf(i, workflow[i.id])}
                  {workflow[i.id]?.owner && <div className="text-xs text-mute">{workflow[i.id].owner}</div>}
                  {!i.active && <div className="text-xs text-mute">anomalies subsided</div>}
                </td>
                <td className="max-w-64 text-xs">
                  {rec ? (
                    <>
                      <span className="font-semibold">{rec.priority}</span> {rec.action}
                    </>
                  ) : (
                    "—"
                  )}
                </td>
              </tr>
            );
          })}
          {!list.length && (
            <tr>
              <td colSpan={8} className="py-4 text-center text-mute">
                No incident candidates at this analysis time.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

export function RecCard({
  rec,
  reviewed,
  onReview,
  approval,
  canApprove,
  onApprove,
  onSimulate,
}: {
  rec: Recommendation;
  reviewed?: boolean;
  onReview?: (v: boolean) => void;
  approval?: { status: string; by: string; at: string };
  canApprove?: boolean;
  onApprove?: (status: "approved" | "rejected") => void;
  onSimulate?: () => void;
}) {
  const tone =
    rec.riskLevel === "investigation"
      ? "border-sky-500/30"
      : rec.riskLevel === "low_risk_change"
        ? "border-amber-500/30"
        : "border-red-500/40";
  return (
    <div className={cx("rounded border bg-panel2 p-2.5 text-sm", tone)}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded bg-accent/20 px-1.5 py-0.5 text-xs font-bold text-accent">{rec.priority}</span>
        <span className="font-medium">{rec.action}</span>
      </div>
      <p className="mt-1 text-mute">{rec.rationale}</p>
      <div className="mt-1.5 flex flex-wrap gap-1.5 text-xs">
        <span className="rounded border border-line px-1.5 py-0.5">{rec.riskLevel.replace(/_/g, " ")}</span>
        {rec.requiresApproval ? (
          <span className="rounded border border-red-500/40 bg-red-500/10 px-1.5 py-0.5 text-red-300">
            Human approval required — never auto-executed
          </span>
        ) : (
          <span className="rounded border border-emerald-500/30 px-1.5 py-0.5 text-emerald-300">Safe to investigate</span>
        )}
        <span className="rounded border border-line px-1.5 py-0.5">Owner: {rec.owner}</span>
        {approval && (
          <span
            className={cx(
              "rounded border px-1.5 py-0.5",
              approval.status === "approved" || approval.status === "simulated"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                : approval.status === "rejected"
                  ? "border-red-500/40 bg-red-500/10 text-red-300"
                  : "border-line text-mute",
            )}
          >
            {approval.status} by {approval.by}
          </span>
        )}
      </div>
      <details className="mt-1.5">
        <summary className="cursor-pointer text-accent">
          Details: outcome, side effects, prerequisites, verification, rollback
        </summary>
        <dl className="mt-1 grid gap-x-3 gap-y-1 sm:grid-cols-[auto_1fr]">
          {[
            ["Expected outcome", rec.expectedOutcome],
            ["Potential side effects", rec.sideEffects],
            ["Prerequisites", rec.prerequisites],
            ["Verification", rec.verification],
            ["Rollback", rec.rollback],
          ].map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-mute">{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </details>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        {rec.evidenceIds.slice(0, 3).map((id) => (
          <EvidenceChip key={id} id={id} />
        ))}
        {canApprove && onApprove && (
          <div className="ml-auto flex flex-wrap items-center gap-1">
            <button
              onClick={() => onApprove("approved")}
              className="rounded border border-emerald-500/40 px-1.5 py-0.5 text-xs text-emerald-300 hover:bg-emerald-500/10"
            >
              Approve
            </button>
            <button
              onClick={() => onApprove("rejected")}
              className="rounded border border-red-500/40 px-1.5 py-0.5 text-xs text-red-300 hover:bg-red-500/10"
            >
              Reject
            </button>
            {onSimulate && (
              <button
                onClick={onSimulate}
                className="rounded border border-accent/40 px-1.5 py-0.5 text-xs text-accent hover:bg-accent/10"
              >
                Simulate dry-run
              </button>
            )}
          </div>
        )}
        {onReview && (
          <label className={cx("flex items-center gap-1 text-xs", !(canApprove && onApprove) && "ml-auto")}>
            <input type="checkbox" checked={!!reviewed} onChange={(e) => onReview(e.target.checked)} /> Reviewed
          </label>
        )}
      </div>
    </div>
  );
}

export { pctf };
