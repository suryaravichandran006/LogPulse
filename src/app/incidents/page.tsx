"use client";
import Link from "next/link";
import { Drawer } from "@/components/Drawer";
import { useMemo, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { EvidenceChip, statusOf } from "@/components/common";
import { Btn, Card, Empty, PageHeader, RiskBadge, SeverityBadge, fmtDT, fmtTime, inputCls } from "@/components/ui";

export default function IncidentCenter() {
  const { analysis: a, url } = useApp();
  const [selected, setSelected] = useState("");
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
  const detail = list.find((item) => item.id === selected);
  const recommendation = a.recommendations.find((item) => item.incidentId === detail?.id);
  const filterCount = [query.trim(), status, sev, svc].filter(Boolean).length;
  return (
    <div className="space-y-4">
      <PageHeader title="Incident Center" subtitle="Review correlated anomalies and prioritize investigation.">
        <details className="triage">
          <summary className="action">Export evidence</summary>
          <div className="mt-2 flex flex-wrap gap-2">
            <a className="export" href={url("export", { type: "anomalies" })}>Anomalies CSV</a>
            <a className="export" href={url("export", { type: "recommendations" })}>Recommendations JSON</a>
          </div>
        </details>
      </PageHeader>
      <section aria-label="Incident inbox" className="rounded-xl border border-line bg-panel">
        <div className="border-b border-line px-4 py-3">
          <h2 className="font-semibold">Investigation inbox</h2>
          <p className="mt-1 text-sm text-mute" role="status">
            {list.length} of {a.incidents.length} candidates · {a.incidents.filter((i) => i.active).length} active · {a.anomalies.filter((x) => x.severity !== "info").length} actionable anomaly episodes
          </p>
        </div>
        <div role="group" aria-label="Incident filters" className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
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
                Clear {filterCount} {filterCount === 1 ? "filter" : "filters"}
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
        </div>
        {list.length ? (
          <ul className="divide-y divide-line">
            {list.map((item) => (
              <li key={item.id} className="relative grid items-start gap-3 px-4 py-4 hover:bg-panel2/50 sm:grid-cols-2 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
                <button type="button" className="absolute inset-0 z-10 rounded-none focus-visible:outline-offset-[-3px]" aria-label={`Preview ${item.id}: ${item.title}`} onClick={() => setSelected(item.id)} />
                <div className="min-w-0">
                  <Link href={`/incidents/${item.id}`} className="relative z-20 inline-flex min-h-6 items-center font-semibold hover:text-accent">{item.title}</Link>
                  <p className="mt-1 text-xs text-mute">{item.id} · last observed {fmtDT(item.lastObservedMs)}</p>
                </div>
                <div className="min-w-0">
                  <p className="mb-1 text-xs text-mute">Affected services</p>
                  {item.affectedServices.slice(0, 2).join(", ") || "None reported"}
                  {item.affectedServices.length > 2 && <span className="ml-1 text-mute">+{item.affectedServices.length - 2}</span>}
                </div>
                <div>
                  <p className="mb-1 text-xs text-mute">Threshold window</p>
                  {item.predictedWindow ? `${fmtTime(item.predictedWindow.fromMs)}–${fmtTime(item.predictedWindow.toMs)} UTC` : "Not estimable"}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <SeverityBadge sev={item.severity} />
                  <RiskBadge cls={item.riskClass} score={item.riskScore} />
                  <span className="whitespace-nowrap rounded-md border border-line px-2 py-1 text-xs">{statusOf(item, a.workflow[item.id])}</span>
                </div>
              </li>
            ))}
          </ul>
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
      </section>
      {detail && (
        <Drawer title={detail.id} onDismiss={() => setSelected("")}>
          <div className="space-y-4">
            <h3 className="text-xl font-semibold">{detail.title}</h3>
            <div className="flex flex-wrap gap-2"><SeverityBadge sev={detail.severity} /><RiskBadge cls={detail.riskClass} score={detail.riskScore} /></div>
            <p>{detail.summary}</p>
            <div><h4 className="font-semibold">Leading hypothesis</h4><p>{detail.hypotheses[0]?.title ?? "Unavailable"}</p></div>
            <div><h4 className="font-semibold">Affected services</h4><p>{detail.affectedServices.join(", ")}</p></div>
            <div><h4 className="font-semibold">Recommended investigation</h4><p>{recommendation?.action ?? "No recommendation available"}</p></div>
            <p className="text-sm text-mute">Owner · {a.workflow[detail.id]?.owner ?? "Unassigned"}</p>
            <div className="flex flex-wrap gap-2">{detail.hypotheses[0]?.supportingEvidence.slice(0, 3).map((id) => <EvidenceChip key={id} id={id} />)}</div>
            <Link className="action primary" href={`/incidents/${detail.id}`}>Investigate incident</Link>
          </div>
        </Drawer>
      )}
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
