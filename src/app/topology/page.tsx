"use client";
import Link from "next/link";
import { useMemo, useState } from "react";
import { useApp } from "@/components/AppProvider";

import { GraphView } from "@/components/GraphView";
import { Card, Empty, HealthBadge, PageHeader, RiskBadge, healthColor, inputCls, pctf } from "@/components/ui";
import type { GraphEdge, GraphNode } from "@/lib/engine/types";

export default function Topology() {
  const { analysis: a } = useApp();
  const [source, setSource] = useState("All");
  const [health, setHealth] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const g = useMemo(() => {
    if (!a) return null;
    const nodes: GraphNode[] = a.services.filter(s => !health || s.status === health).map((s) => ({
      id: `svc:${s.service}`,
      type: s.tier === 0 ? "infrastructure" : "service",
      label: s.label,
      service: s.service,
      detail: `${s.status} · risk ${s.risk.score}`,
    }));
    const ids = new Set(nodes.map(n => n.id));
    const edges: GraphEdge[] = a.topology.edges
      .filter((e) => source === "All" || e.source === source || e.source === "both")
      .map((e) => ({
        id: `${e.from}>${e.to}`,
        source: `svc:${e.from}`,
        target: `svc:${e.to}`,
        type: "depends_on",
        inferred: e.source === "inferred",
        label: e.source,
      }));
    return { nodes, edges: edges.filter(e => ids.has(e.source) && ids.has(e.target)) };
  }, [a, source, health]);
  if (!a || !g) return <Empty title="No analysis available" />;
  const visible = new Set(g.nodes.map(n => n.id));
  const s = a.services.find(x => `svc:${x.service}` === sel && visible.has(sel))
    ?? a.services.filter(x => visible.has(`svc:${x.service}`)).sort((x, y) => y.risk.score - x.risk.score)[0];
  const trans = (start: string, dir: "up" | "down") => {
    const seen = new Set<string>([start]);
    const st = [start];
    while (st.length) {
      const c = st.pop()!;
      for (const e of a.topology.edges) {
        const n = dir === "down" ? (e.to === c ? e.from : null) : e.from === c ? e.to : null;
        if (n && !seen.has(n)) {
          seen.add(n);
          st.push(n);
        }
      }
    }
    seen.delete(start);
    return [...seen];
  };
  const blast = s ? trans(s.service, "down") : [];
  return (
    <div className="space-y-4">
      <PageHeader
        title="Service Topology"
        subtitle="Dependency map with historical health at the selected analysis time. Arrows point from a service to what it depends on. Configured and trace-inferred dependencies are distinguished."
      />

      <div className="grid gap-4 xl:grid-cols-3">
        <Card
          title="Dependency graph"
          className="xl:col-span-2"
          subtitle="Node border colour = health (also shown as text in the details panel). Dashed borders = Tier-0 shared infrastructure."
        >
          <div className="switches mb-4">
            {["All", "configured", "inferred"].map((k) => (
              <button key={k} aria-pressed={source === k} onClick={() => setSource(k)}>
                {k === "All" ? "All dependencies" : k === "configured" ? "Configured" : "Inferred"}
              </button>
            ))}
          </div>
          <label className="mb-3 flex items-center gap-2 text-xs text-mute">
            Health
            <select className={inputCls} value={health} onChange={e => { setHealth(e.target.value); setSel(null); }}>
              <option value="">All health states</option>
              {Object.keys(healthColor).map(h => <option key={h} value={h}>{h.replace("_", " ")}</option>)}
            </select>
          </label>
          {g.nodes.length === 0 ? <Empty title="No services match this health filter" /> : <GraphView
            nodes={g.nodes}
            edges={g.edges}
            selectedId={sel}
            onSelect={setSel}
            highlightPath={false}
            nodeFill={(n) => healthColor[a.services.find((x) => `svc:${x.service}` === n.id)?.status ?? "unknown"]}
          />}
          <div className="mt-2 flex flex-wrap gap-3 text-xs text-mute">
            {(["healthy", "degraded", "at_risk", "critical", "unknown"] as const).map((h) => (
              <span key={h} className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-full" style={{ background: healthColor[h] }} />
                {h.replace("_", " ")}
              </span>
            ))}
          </div>
        </Card>
        <Card title={s ? s.label : "Service details"} subtitle={s && !sel ? "Highest-risk visible service" : undefined}>
          {!s && (
            <p className="text-sm text-mute">Select a service to see health, dependencies and potential blast radius.</p>
          )}
          {s && (
            <div className="space-y-2 text-sm">
              <div className="flex items-center gap-2">
                <HealthBadge status={s.status} />
                <RiskBadge cls={s.risk.riskClass} score={s.risk.score} />
              </div>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                <dt className="text-mute">Tier</dt>
                <dd>{s.tier}</dd>
                <dt className="text-mute">Error rate</dt>
                <dd>
                  {s.errorRate != null ? pctf(s.errorRate) : "n/a"}{" "}
                  {s.slo.errorOk === false && <span className="text-red-300">(SLO breach)</span>}
                </dd>
                <dt className="text-mute">Latency</dt>
                <dd>{s.latencyMs != null ? `${s.latencyMs.toFixed(0)} ms` : "n/a"}</dd>
                <dt className="text-mute">CPU / Mem / Disk</dt>
                <dd>{[s.cpu, s.memory, s.disk].map((v) => (v == null ? "n/a" : `${v.toFixed(0)}%`)).join(" / ")}</dd>
                <dt className="text-mute">Active anomalies</dt>
                <dd>{s.activeAnomalies}</dd>
                <dt className="text-mute">Observed incidents</dt>
                <dd>
                  {s.incidentIds.length
                    ? s.incidentIds.map((id) => (
                        <Link key={id} className="mr-2 text-accent" href={"/incidents/" + id}>
                          {id}
                        </Link>
                      ))
                    : "none"}
                </dd>
                <dt className="text-mute">Data freshness</dt>
                <dd>{s.freshnessMin ?? "n/a"} min</dd>
              </dl>
              <div className="flex flex-wrap gap-2">
                <Link className="action" href={"/predictive?service=" + encodeURIComponent(s.service)}>
                  Forecast
                </Link>
                <Link className="action" href={"/logs?q=" + encodeURIComponent("service:" + s.service)}>
                  Service logs
                </Link>
              </div>
              <p>
                <b>Depends on:</b> {s.upstream.join(", ") || "—"}
              </p>
              <p>
                <b>Depended on by:</b> {s.downstream.join(", ") || "—"}
              </p>
              <p>
                <b>Potential downstream exposure if this degrades</b> (hypothetical): {blast.join(", ") || "none"}
              </p>
            </div>
          )}
        </Card>
      </div>
      <details className="fold">
        <summary>{g.edges.length} dependency edges</summary>
        <Card title="Dependency edges">
          <table className="w-full text-left text-sm">
            <thead className="text-xs uppercase text-mute">
              <tr>
                <th className="py-1">From (depends on)</th>
                <th>To</th>
                <th>Source</th>
                <th>Observed trace support</th>
              </tr>
            </thead>
            <tbody>
              {a.topology.edges
                .filter((e) => g.edges.some(edge => edge.id === `${e.from}>${e.to}`))
                .map((e) => (
                  <tr key={`${e.from}>${e.to}`} className="border-t border-line">
                    <td className="py-1">{e.from}</td>
                    <td>{e.to}</td>
                    <td>
                      {e.source === "configured"
                        ? "configured"
                        : e.source === "both"
                          ? "configured + observed in traces"
                          : "inferred from traces only"}
                    </td>
                    <td className="tabnum">{e.support ?? "—"}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </Card>
      </details>
    </div>
  );
}
