"use client";
import { useMemo, useState, useEffect } from "react";
import Link from "next/link";
import { useApp } from "@/components/AppProvider";
import { EvidenceChip } from "@/components/common";
import { EDGE_STYLE, GraphView } from "@/components/GraphView";
import type { GraphNode } from "@/lib/engine/types";
import { Card, Empty, PageHeader, SeverityBadge, fmtTime, inputCls } from "@/components/ui";

const SEV_RANK: Record<string, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

export default function RootCause() {
  const { analysis: a } = useApp();
  const [incId, setIncId] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [minSev, setMinSev] = useState("info");
  const [svc, setSvc] = useState("");
  const [mode, setMode] = useState<"leading" | "path" | "full">("leading");
  const [showAnoms, setShowAnoms] = useState(true);
  useEffect(() => {
    const id = new URLSearchParams(location.search).get("incident");
    if (id) {
      const frame = requestAnimationFrame(() => setIncId(id));
      return () => cancelAnimationFrame(frame);
    }
  }, []);
  const [path, setPath] = useState(true);
  const [tFrac, setTFrac] = useState<[number, number]>([0, 1]);
  const inc = a?.incidents.find((i) => i.id === incId) ?? a?.incidents[0];
  const g = useMemo(() => {
    if (!inc) return null;
    const ts = inc.graph.nodes.map((n) => n.ts).filter((t): t is number => t != null);
    const lo = Math.min(...ts, inc.firstObservedMs);
    const hi = Math.max(...ts, inc.lastObservedMs);
    const from = lo + (hi - lo) * tFrac[0];
    const to = lo + (hi - lo) * tFrac[1];
    const nodes = inc.graph.nodes.filter((n) => {
      if (["service", "infrastructure", "incident", "hypothesis", "recommendation"].includes(n.type)) return true;
      if (!showAnoms) return false;
      if (n.severity && SEV_RANK[n.severity] < SEV_RANK[minSev]) return false;
      if (svc && n.service !== svc) return false;
      if (n.ts != null && (n.ts < from - 1 || n.ts > to + 1)) return false;
      return true;
    }).map(n => {
      const rec = n.type === "recommendation" ? a?.recommendations.find(r => r.id === n.refId) : undefined;
      return rec ? { ...n, label: rec.action } : n;
    });
    const available = new Set(nodes.map((n) => n.id));
    const edges = inc.graph.edges.filter((e) => available.has(e.source) && available.has(e.target));
    const hypothesis = inc.hypotheses[0];
    const focus = hypothesis ? `hyp:${hypothesis.id}` : null;
    const pathIds = new Set(inc.blastRadius.propagationPath.map((id) => `svc:${id}`));
    const kept = new Set<string>();
    if (mode === "path") {
      for (const id of pathIds) kept.add(id);
      for (const e of edges) if (e.onPath || (pathIds.has(e.source) && pathIds.has(e.target))) {
        kept.add(e.source);
        kept.add(e.target);
      }
    } else if (mode === "leading" && focus) {
      kept.add(focus);
      if (hypothesis) kept.add(`svc:${hypothesis.service}`);
      for (const e of edges) if (e.source === focus || e.target === focus) {
        kept.add(e.source);
        kept.add(e.target);
      }
      for (const id of inc.blastRadius.directlyAffected) kept.add(`svc:${id}`);
      const nearby = new Set(kept);
      for (const e of edges) if (e.type === "temporally_precedes" && nearby.has(e.source)) kept.add(e.target);
      for (const n of nodes) if (n.type === "incident" || n.type === "recommendation") kept.add(n.id);
    }
    return kept.size
      ? { nodes: nodes.filter(n => kept.has(n.id)), edges: edges.filter(e => kept.has(e.source) && kept.has(e.target)), from, to }
      : { nodes, edges, from, to };
  }, [inc, minSev, svc, showAnoms, tFrac, mode, a?.recommendations]);
  if (!a) return <Empty title="No analysis available" />;
  if (!inc || !g)
    return (
      <div className="space-y-4">
        <PageHeader title="Root Cause Explorer" />
        <Empty
          title="No incident candidate at this analysis time"
          hint="Move the analysis time into an incident (Incident Replay) or pick a failure scenario in the header."
        />
      </div>
    );
  const lead = inc.hypotheses[0];
  const selectedHyp = inc.hypotheses.find(h => `hyp:${h.id}` === sel);
  const inspectedHyp = selectedHyp ?? lead;
  const node: GraphNode | undefined = g.nodes.find((n) => n.id === sel) ?? inc.graph.nodes.find((n) => n.id === sel)
    ?? (inspectedHyp ? { id: `hyp:${inspectedHyp.id}`, type: "hypothesis", label: inspectedHyp.title,
      refId: inspectedHyp.id, service: inspectedHyp.service } : undefined);
  const relationships = node ? g.edges.filter(e => e.source === node.id || e.target === node.id) : [];
  const anom =
    node?.type === "metric_anomaly" || node?.type === "log_event" ? a.anomalies.find((x) => x.id === node.refId) : null;
  const hyp = node?.type === "hypothesis" ? inc.hypotheses.find((h) => h.id === node.refId) : null;
  const rec = node?.type === "recommendation" ? a.recommendations.find((r) => r.id === node.refId) : null;
  const svcNode =
    node && (node.type === "service" || node.type === "infrastructure")
      ? a.services.find((s) => s.service === node.service)
      : null;
  return (
    <div className="space-y-4">
      <PageHeader title="Root Cause Explorer" subtitle="Trace the evidence behind ranked hypotheses.">
        <select
          className={inputCls}
          value={inc.id}
          onChange={(e) => {
            setIncId(e.target.value);
            setSel(null);
          }}
          aria-label="Select incident"
        >
          {a.incidents.map((i) => (
            <option key={i.id} value={i.id}>
              {i.id} — {i.title}
            </option>
          ))}
        </select>
      </PageHeader>

      <div className="switches" role="group" aria-label="Investigation view">
        {([["leading", "Leading hypothesis"], ["path", "Propagation path"], ["full", "Full evidence graph"]] as const).map(([value, label]) => (
          <button key={value} aria-pressed={mode === value} onClick={() => { setMode(value); setSel(null); }}>{label}</button>
        ))}
      </div>
      <details className="fold">
        <summary>Evidence filters · {showAnoms ? "Expanded" : "Core relationships"}</summary>
        <Card title="Filters">
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <label className="flex items-center gap-1">
              Min severity{" "}
              <select className={inputCls} value={minSev} onChange={(e) => setMinSev(e.target.value)}>
                {Object.keys(SEV_RANK).map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1">
              Service{" "}
              <select className={inputCls} value={svc} onChange={(e) => setSvc(e.target.value)}>
                <option value="">all</option>
                {inc.affectedServices.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={showAnoms} onChange={(e) => setShowAnoms(e.target.checked)} /> Show
              anomaly/log/deploy nodes
            </label>
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={path} onChange={(e) => setPath(e.target.checked)} /> Highlight likely
              propagation path
            </label>
            <label className="flex items-center gap-1">
              Time {fmtTime(g.from)}–{fmtTime(g.to)} UTC
              <input
                type="range"
                min={0}
                max={100}
                value={tFrac[0] * 100}
                onChange={(e) => setTFrac([Math.min(+e.target.value / 100, tFrac[1]), tFrac[1]])}
                aria-label="Time range start"
              />
              <input
                type="range"
                min={0}
                max={100}
                value={tFrac[1] * 100}
                onChange={(e) => setTFrac([tFrac[0], Math.max(+e.target.value / 100, tFrac[0])])}
                aria-label="Time range end"
              />
            </label>
          </div>
        </Card>
      </details>
      <div className="grid gap-4 xl:grid-cols-3">
        <Card
          title={`${inc.id} evidence graph`}
          subtitle={`${g.nodes.length} nodes · ${g.edges.length} relationships. Click a node to inspect; unrelated nodes dim.`}
          className="xl:col-span-2"
        >
          <GraphView nodes={g.nodes} edges={g.edges} selectedId={sel} onSelect={setSel} highlightPath={path} />
          <p className="mt-2 text-xs text-mute">
            Dashed amber arrows are <b>potential</b> (hypothetical) impact, not observed outages. Dashed borders mark shared
            infrastructure.
          </p>
        </Card>
        <div className="space-y-4">
          <Card title={sel ? "Evidence inspector" : "Leading hypothesis"}>
            {!node && <p className="text-sm text-mute">No ranked hypothesis is available for this incident.</p>}
            {node && (
              <div className="space-y-2 text-sm">
                <div className="text-xs uppercase tracking-wide text-mute">{node.type.replace(/_/g, " ")}</div>
                <div className="font-semibold">{node.label}</div>
                {node.severity && <SeverityBadge sev={node.severity} />}
                {node.detail && <p className="text-mute">{node.detail}</p>}
                {anom && (
                  <>
                    <p>{anom.explanation}</p>
                    <div className="flex flex-wrap gap-1">
                      {anom.evidenceIds.map((e) => (
                        <EvidenceChip key={e} id={e} />
                      ))}
                    </div>
                  </>
                )}
                {hyp && (
                  <>
                    <ul className="space-y-1">
                      {hyp.factors.map((f) => (
                        <li key={f.name}>
                          <b>{f.name}</b> {Math.round(f.value * 100)}% — <span className="text-mute">{f.note}</span>
                        </li>
                      ))}
                    </ul>
                    <div className="flex flex-wrap gap-1">
                      {hyp.supportingEvidence.map((e) => (
                        <EvidenceChip key={e} id={e} />
                      ))}
                    </div>
                    {hyp.contradictingEvidence.length > 0 && (
                      <p className="text-amber-300">Contradicting: {hyp.contradictingEvidence.join(" ")}</p>
                    )}
                  </>
                )}
                {rec && (
                  <>
                    <p>{rec.rationale}</p>
                    <p className="text-mute">
                      {rec.riskLevel.replace(/_/g, " ")}
                      {rec.requiresApproval ? " · human approval required" : ""}
                    </p>
                  </>
                )}
                {relationships.length > 0 && (
                  <details className="fold">
                    <summary>{relationships.length} visible relationships</summary>
                    <ul className="mt-2 space-y-2 text-xs text-mute">
                      {relationships.map((e) => (
                        <li key={e.id}>{g.nodes.find(n => n.id === e.source)?.label} → {g.nodes.find(n => n.id === e.target)?.label} · {EDGE_STYLE[e.type].label}{e.label ? ` · ${e.label}` : ""}{e.inferred ? " · Inferred" : ""}</li>
                      ))}
                    </ul>
                  </details>
                )}
                <Link className="inline-block text-accent" href={`/incidents/${inc.id}`}>Open incident</Link>
                {node.service && <Link className="ml-3 text-accent" href={`/logs?q=${encodeURIComponent("service:" + node.service)}`}>Service logs</Link>}
                {svcNode && (
                  <>
                    <p>
                      Health: {svcNode.status} · risk {svcNode.risk.score} · upstream {svcNode.upstream.join(", ") || "none"}{" "}
                      · downstream {svcNode.downstream.join(", ") || "none"}
                    </p>
                    <div className="flex flex-wrap gap-1">
                      {a.anomalies
                        .filter((x) => x.service === svcNode.service && inc.anomalyIds.includes(x.id))
                        .flatMap((x) => x.evidenceIds)
                        .slice(0, 6)
                        .map((e) => (
                          <EvidenceChip key={e} id={e} />
                        ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </Card>
          <Card title="Ranked hypotheses">
            <ol className="space-y-2 text-sm">
              {inc.hypotheses.slice(0, 5).map((h, i) => (
                <li key={h.id} className={`rounded border p-2 ${i === 0 ? "border-accent/60 bg-accent/5" : "border-line"}`}>
                  <button className="w-full text-left" onClick={() => { if (i > 0) setMode("full"); setSel(`hyp:${h.id}`); }}>
                    <b>
                      {i + 1}. {h.title}
                    </b>
                    <span className="tabnum float-right text-accent">{h.score}</span>
                  </button>
                  <div className="text-xs capitalize text-mute">{h.role.replace(/_/g, " ")}</div>
                </li>
              ))}
            </ol>
            <p className="mt-2 text-xs text-mute">Alternatives: {inc.alternatives[0]}</p>
            <Link href={`/incidents/${inc.id}`} className="mt-1 inline-block text-sm text-accent">
              Open incident →
            </Link>
          </Card>
        </div>
      </div>
    </div>
  );
}
