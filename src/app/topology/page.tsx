"use client";
import { useMemo, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { ModeNotice } from "@/components/common";
import { GraphView } from "@/components/GraphView";
import { Card, Empty, HealthBadge, PageHeader, RiskBadge, healthColor, pctf } from "@/components/ui";
import type { GraphEdge, GraphNode } from "@/lib/engine/types";

export default function Topology() {
  const { analysis: a } = useApp();
  const [sel, setSel] = useState<string | null>(null);
  const g = useMemo(() => {
    if (!a) return null;
    const nodes: GraphNode[] = a.services.map((s) => ({ id: `svc:${s.service}`, type: s.tier === 0 ? "infrastructure" : "service", label: s.label, service: s.service, detail: `${s.status} · risk ${s.risk.score}` }));
    const edges: GraphEdge[] = a.topology.edges.map((e) => ({ id: `${e.from}>${e.to}`, source: `svc:${e.from}`, target: `svc:${e.to}`, type: "depends_on", inferred: e.source === "inferred", label: e.source === "inferred" ? "inferred" : undefined }));
    return { nodes, edges };
  }, [a]);
  if (!a || !g) return <Empty title="No analysis available" />;
  const s = a.services.find((x) => `svc:${x.service}` === sel);
  const trans = (start: string, dir: "up" | "down") => {
    const seen = new Set<string>();
    const st = [start];
    while (st.length) {
      const c = st.pop()!;
      for (const e of a.topology.edges) {
        const n = dir === "down" ? (e.to === c ? e.from : null) : e.from === c ? e.to : null;
        if (n && !seen.has(n)) { seen.add(n); st.push(n); }
      }
    }
    return [...seen];
  };
  const blast = s ? trans(s.service, "down") : [];
  return (
    <div className="space-y-4">
      <PageHeader title="Service Topology" subtitle="Dependency map with live health at the selected analysis time. Arrows point from a service to what it depends on. Configured and trace-inferred dependencies are distinguished." />
      <ModeNotice />
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Dependency graph" className="xl:col-span-2" subtitle="Node border colour = health (also shown as text in the details panel). Dashed borders = Tier-0 shared infrastructure.">
          <GraphView nodes={g.nodes} edges={g.edges} selectedId={sel} onSelect={setSel} highlightPath={false} nodeFill={(n) => healthColor[a.services.find((x) => `svc:${x.service}` === n.id)?.status ?? "unknown"]} />
          <div className="mt-2 flex flex-wrap gap-3 text-[11px] text-mute">{(["healthy", "degraded", "at_risk", "critical", "unknown"] as const).map((h) => <span key={h} className="flex items-center gap-1"><span className="h-2 w-2 rounded-full" style={{ background: healthColor[h] }} />{h.replace("_", " ")}</span>)}</div>
        </Card>
        <Card title={s ? s.label : "Service details"}>
          {!s && <p className="text-[12px] text-mute">Select a service to see health, dependencies and potential blast radius.</p>}
          {s && (
            <div className="space-y-2 text-[12px]">
              <div className="flex items-center gap-2"><HealthBadge status={s.status} /><RiskBadge cls={s.risk.riskClass} score={s.risk.score} /></div>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                <dt className="text-mute">Tier</dt><dd>{s.tier}</dd>
                <dt className="text-mute">Error rate</dt><dd>{s.errorRate != null ? pctf(s.errorRate) : "n/a"} {s.slo.errorOk === false && <span className="text-red-300">(SLO breach)</span>}</dd>
                <dt className="text-mute">Latency</dt><dd>{s.latencyMs != null ? `${s.latencyMs.toFixed(0)} ms` : "n/a"}</dd>
                <dt className="text-mute">CPU / Mem / Disk</dt><dd>{[s.cpu, s.memory, s.disk].map((v) => (v == null ? "n/a" : `${v.toFixed(0)}%`)).join(" / ")}</dd>
                <dt className="text-mute">Active anomalies</dt><dd>{s.activeAnomalies}</dd>
                <dt className="text-mute">Incidents</dt><dd>{s.incidentIds.join(", ") || "none"}</dd>
                <dt className="text-mute">Data freshness</dt><dd>{s.freshnessMin ?? "n/a"} min</dd>
              </dl>
              <p><b>Depends on:</b> {s.upstream.join(", ") || "—"}</p>
              <p><b>Depended on by:</b> {s.downstream.join(", ") || "—"}</p>
              <p><b>Potential downstream exposure if this degrades</b> (hypothetical): {blast.join(", ") || "none"}</p>
            </div>
          )}
        </Card>
      </div>
      <Card title="Dependency edges">
        <table className="w-full text-left text-[12px]"><thead className="text-[11px] uppercase text-mute"><tr><th className="py-1">From (depends on)</th><th>To</th><th>Source</th><th>Observed trace support</th></tr></thead><tbody>
          {a.topology.edges.map((e) => <tr key={`${e.from}${e.to}`} className="border-t border-line"><td className="py-1">{e.from}</td><td>{e.to}</td><td>{e.source === "configured" ? "configured" : e.source === "both" ? "configured + observed in traces" : "inferred from traces only"}</td><td className="tabnum">{e.support ?? "—"}</td></tr>)}
        </tbody></table>
      </Card>
    </div>
  );
}
