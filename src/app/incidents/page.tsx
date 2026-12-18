"use client";
import { useMemo, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { IncidentTable, statusOf } from "@/components/common";
import { Btn, Card, Empty, PageHeader, inputCls } from "@/components/ui";

export default function IncidentCenter() {
  const { analysis: a, url } = useApp();
  const [sev, setSev] = useState("");
  const [svc, setSvc] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [sort, setSort] = useState("Priority");
  const list = useMemo(
    () =>
      (a?.incidents ?? [])
        .filter(
          (i) =>
            (!status || statusOf(i, a?.workflow[i.id]) === status) &&
            [i.id, i.title, ...i.affectedServices].join(" ").toLowerCase().includes(query.trim().toLowerCase()) &&
            (!sev || i.severity === sev) &&
            (!svc || i.affectedServices.includes(svc)),
        )
        .sort((x, y) =>
          sort === "Newest" ? y.firstObservedMs - x.firstObservedMs : sort === "Risk" ? y.riskScore - x.riskScore : 0,
        ),
    [a, sev, svc, query, status, sort],
  );
  if (!a) return <Empty title="No analysis available" />;
  return (
    <div className="space-y-4">
      <PageHeader title="Incident Center" subtitle="Review correlated anomalies and prioritize investigation.">
        <a className="export" href={url("export", { type: "anomalies" })}>
          Export anomalies CSV
        </a>
        <a className="export" href={url("export", { type: "recommendations" })}>
          Export recommendations JSON
        </a>
      </PageHeader>

      <Card
        title={`${list.length} incident candidate(s)`}
        subtitle={`${a.anomalies.filter((x) => x.severity !== "info").length} actionable anomaly episodes were correlated into ${a.incidents.length} incident candidate(s)`}
        actions={
          <>
            <input
              className={inputCls}
              placeholder="Find incident or service"
              aria-label="Find incident"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <select
              className={inputCls}
              value={status}
              aria-label="Workflow status"
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">All statuses</option>
              {Array.from(new Set(a.incidents.map((i) => statusOf(i, a.workflow[i.id])))).map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            <select className={inputCls} value={sort} aria-label="Sort incidents" onChange={(e) => setSort(e.target.value)}>
              {["Priority", "Risk", "Newest"].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            {(query || sev || svc || status) && (
              <Btn
                onClick={() => {
                  setQuery("");
                  setSev("");
                  setSvc("");
                  setStatus("");
                }}
              >
                Clear filters
              </Btn>
            )}
            <select
              className={inputCls}
              value={sev}
              onChange={(e) => setSev(e.target.value)}
              aria-label="Filter by severity"
            >
              <option value="">All severities</option>
              {["critical", "high", "medium", "low"].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            <select className={inputCls} value={svc} onChange={(e) => setSvc(e.target.value)} aria-label="Filter by service">
              <option value="">All services</option>
              {a.services.map((s) => (
                <option key={s.service} value={s.service}>
                  {s.label}
                </option>
              ))}
            </select>
          </>
        }
      >
        {list.length ? (
          <IncidentTable incidents={list} workflow={a.workflow} />
        ) : a.incidents.length ? (
          <Empty title="No matches" hint="Clear filters to see all candidates." />
        ) : (
          <Empty
            title="No incident candidates at this analysis time"
            hint={
              a.benign.length
                ? "Benign traffic surge(s) were detected and explained; they are not incidents."
                : "Everything observed is within baseline. Use Incident Replay to move through time."
            }
          />
        )}
      </Card>
      <details className="fold">
        <summary>Anomaly episodes · {a.anomalies.length}</summary>
        <Card
          title="Anomaly episodes"
          subtitle="Persistent deviations (consecutive windows) detected by the Log Intelligence Agent. Info = benign context."
        >
          <div className="max-h-96 overflow-auto">
            <table className="w-full min-w-[800px] text-left text-sm">
              <thead className="sticky top-0 bg-panel text-xs uppercase tracking-wide text-mute">
                <tr>
                  <th className="py-1">ID</th>
                  <th>Service</th>
                  <th>Category</th>
                  <th>Severity</th>
                  <th>Observed</th>
                  <th>Expected</th>
                  <th>z</th>
                  <th>Windows</th>
                  <th>Ongoing</th>
                </tr>
              </thead>
              <tbody>
                {a.anomalies.map((x) => (
                  <tr key={x.id} className="border-t border-line">
                    <td className="py-1 font-mono text-xs">{x.id}</td>
                    <td>{x.service}</td>
                    <td>{x.category.replace(/_/g, " ")}</td>
                    <td>
                      {x.severity}
                      {x.benign ? " (benign)" : ""}
                    </td>
                    <td className="tabnum">{x.observed}</td>
                    <td className="tabnum">{x.expected}</td>
                    <td className="tabnum">{x.deviation}</td>
                    <td>{x.windows}</td>
                    <td>{x.ongoing ? "yes" : "no"}</td>
                  </tr>
                ))}
                {!a.anomalies.length && (
                  <tr>
                    <td colSpan={9} className="py-3 text-center text-mute">
                      No anomalies detected.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </details>
    </div>
  );
}
