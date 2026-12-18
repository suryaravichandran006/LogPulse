"use client";
import { useMemo } from "react";
import type { EdgeType, GraphEdge, GraphNode } from "@/lib/engine/types";
import { healthColor } from "./ui";

export const EDGE_STYLE: Record<EdgeType, { color: string; dash?: string; label: string; width: number }> = {
  depends_on: { color: "#94a3b8", label: "Depends on", width: 1.5 },
  temporally_precedes: { color: "#22d3ee", dash: "6 4", label: "Temporally precedes", width: 1.5 },
  shares_trace: { color: "#a78bfa", label: "Shares trace", width: 2 },
  shares_error_signature: { color: "#f472b6", dash: "2 3", label: "Shares error signature", width: 1.5 },
  correlates_with: { color: "#64748b", label: "Correlates with / observed on", width: 1 },
  supports: { color: "#34d399", label: "Supports hypothesis", width: 1.5 },
  contradicts: { color: "#f87171", dash: "5 3", label: "Contradicts hypothesis", width: 1.5 },
  potentially_affects: { color: "#fbbf24", dash: "4 4", label: "Potentially affects (hypothetical)", width: 1.5 },
  recommended_for: { color: "#60a5fa", label: "Recommended for", width: 1.5 },
};

const SEV_FILL: Record<string, string> = { info: "#0ea5e9", low: "#34d399", medium: "#fbbf24", high: "#fb923c", critical: "#f87171" };

export interface LaidNode extends GraphNode {
  x: number;
  y: number;
  w: number;
  h: number;
  health?: string;
}

export function layoutGraph(nodes: GraphNode[], edges: GraphEdge[]): { nodes: LaidNode[]; width: number; height: number } {
  const svc = nodes.filter((n) => n.type === "service" || n.type === "infrastructure");
  const ids = new Set(svc.map((n) => n.id));
  const rank = new Map<string, number>(svc.map((n) => [n.id, 0]));
  const dep = edges.filter((e) => e.type === "depends_on" && ids.has(e.source) && ids.has(e.target));
  for (let it = 0; it < 12; it++) for (const e of dep) rank.set(e.target, Math.max(rank.get(e.target)!, rank.get(e.source)! + 1));
  const attached = new Map<string, GraphNode[]>();
  const side: GraphNode[] = [];
  for (const n of nodes) {
    if (ids.has(n.id)) continue;
    if (["incident", "hypothesis", "recommendation"].includes(n.type)) side.push(n);
    else {
      const k = `svc:${n.service}`;
      if (ids.has(k)) attached.set(k, [...(attached.get(k) ?? []), n]);
      else side.push(n);
    }
  }
  const rows = new Map<number, GraphNode[]>();
  for (const n of svc) rows.set(rank.get(n.id)!, [...(rows.get(rank.get(n.id)!) ?? []), n]);
  const laid: LaidNode[] = [];
  let y = 30;
  const colW = 200;
  let maxX = 0;
  for (const r of [...rows.keys()].sort((a, b) => a - b)) {
    const row = rows.get(r)!.sort((a, b) => a.label.localeCompare(b.label));
    const stack = Math.max(0, ...row.map((n) => (attached.get(n.id) ?? []).length));
    row.forEach((n, i) => {
      const x = 20 + i * colW;
      laid.push({ ...n, x, y, w: 170, h: 32 });
      (attached.get(n.id) ?? []).forEach((a, k) => laid.push({ ...a, x: x + 10, y: y + 40 + k * 24, w: 160, h: 20 }));
      maxX = Math.max(maxX, x + 180);
    });
    y += 60 + stack * 24 + 20;
  }
  side.forEach((n, i) => laid.push({ ...n, x: maxX + 40, y: 30 + i * 52, w: 220, h: 40 }));
  return { nodes: laid, width: maxX + (side.length ? 290 : 40), height: Math.max(y, side.length * 52 + 40) + 10 };
}

export function GraphView({ nodes, edges, selectedId, onSelect, highlightPath = true, height = 520, nodeFill }: { nodes: GraphNode[]; edges: GraphEdge[]; selectedId?: string | null; onSelect?: (id: string | null) => void; highlightPath?: boolean; height?: number; nodeFill?: (n: GraphNode) => string | undefined }) {
  const lay = useMemo(() => layoutGraph(nodes, edges), [nodes, edges]);
  const pos = useMemo(() => new Map(lay.nodes.map((n) => [n.id, n])), [lay]);
  const neighbors = useMemo(() => {
    const s = new Set<string>();
    if (selectedId) {
      s.add(selectedId);
      for (const e of edges) {
        if (e.source === selectedId) s.add(e.target);
        if (e.target === selectedId) s.add(e.source);
      }
    }
    return s;
  }, [selectedId, edges]);
  const used = [...new Set(edges.map((e) => e.type))];
  return (
    <div>
      <div className="overflow-auto rounded border border-line bg-panel2" style={{ maxHeight: height }}>
        <svg width={lay.width} height={lay.height} role="img" aria-label={`Graph with ${nodes.length} nodes and ${edges.length} relationships`} onClick={() => onSelect?.(null)}>
          <defs>
            {Object.entries(EDGE_STYLE).map(([k, s]) => (
              <marker key={k} id={`arr-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" fill={s.color} />
              </marker>
            ))}
          </defs>
          {edges.map((e) => {
            const a = pos.get(e.source);
            const b = pos.get(e.target);
            if (!a || !b) return null;
            const st = EDGE_STYLE[e.type];
            const x1 = a.x + a.w / 2;
            const y1 = a.y + a.h / 2;
            const x2 = b.x + b.w / 2;
            const y2 = b.y + b.h / 2;
            const dx = x2 - x1;
            const dy = y2 - y1;
            const len = Math.hypot(dx, dy) || 1;
            const cutA = Math.min(len / 2, Math.abs(dy) > Math.abs(dx) * 0.4 ? a.h / 2 + 2 : a.w / 2 + 2);
            const cutB = Math.min(len / 2, Math.abs(dy) > Math.abs(dx) * 0.4 ? b.h / 2 + 6 : b.w / 2 + 6);
            const sx = x1 + (dx / len) * cutA;
            const sy = y1 + (dy / len) * cutA;
            const ex = x2 - (dx / len) * cutB;
            const ey = y2 - (dy / len) * cutB;
            const mx = (sx + ex) / 2 - (dy / len) * 18;
            const my = (sy + ey) / 2 + (dx / len) * 18;
            const dim = selectedId && !(neighbors.has(e.source) && neighbors.has(e.target));
            const path = highlightPath && e.onPath;
            return (
              <g key={e.id} opacity={dim ? 0.12 : 1}>
                <path d={`M ${sx} ${sy} Q ${mx} ${my} ${ex} ${ey}`} fill="none" stroke={path ? "#f87171" : st.color} strokeWidth={path ? 3 : st.width} strokeDasharray={st.dash} markerEnd={`url(#arr-${e.type})`}>
                  <title>{`${st.label}${e.label ? ` — ${e.label}` : ""}${e.inferred ? " (inferred)" : ""}`}</title>
                </path>
                {e.label && (e.type === "temporally_precedes" || e.type === "shares_trace") && (
                  <text x={mx} y={my} fontSize={9} fill={st.color} textAnchor="middle">{e.label}</text>
                )}
              </g>
            );
          })}
          {lay.nodes.map((n) => {
            const sel = n.id === selectedId;
            const dim = selectedId && !neighbors.has(n.id);
            const isSvc = n.type === "service" || n.type === "infrastructure";
            const fill = nodeFill?.(n) ?? (n.severity ? SEV_FILL[n.severity] : n.type === "hypothesis" ? "#a78bfa" : n.type === "recommendation" ? "#60a5fa" : n.type === "deployment" ? "#22d3ee" : n.type === "incident" ? "#f87171" : "#64748b");
            return (
              <g key={n.id} transform={`translate(${n.x},${n.y})`} opacity={dim ? 0.2 : 1} style={{ cursor: "pointer" }} tabIndex={0} role="button" aria-label={`${n.type.replace(/_/g, " ")}: ${n.label}`} onClick={(ev) => { ev.stopPropagation(); onSelect?.(n.id); }} onKeyDown={(ev) => (ev.key === "Enter" || ev.key === " ") && onSelect?.(n.id)}>
                <rect width={n.w} height={n.h} rx={isSvc ? 6 : 4} fill="var(--panel)" stroke={sel ? "var(--accent)" : fill} strokeWidth={sel ? 3 : isSvc ? 2 : 1.2} strokeDasharray={n.type === "infrastructure" ? "5 3" : undefined} />
                <rect width={5} height={n.h} rx={2} fill={fill} />
                <text x={12} y={n.h / 2 + 4} fontSize={isSvc ? 12 : 10.5} fill="var(--ink)" fontWeight={isSvc ? 600 : 400}>
                  {(n.type === "hypothesis" ? "◆ " : n.type === "recommendation" ? "➜ " : n.type === "deployment" ? "⇪ " : n.type === "metric_anomaly" ? "∿ " : n.type === "log_event" ? "≣ " : n.type === "infrastructure" ? "▣ " : "") + (n.label.length > (isSvc ? 22 : 28) ? `${n.label.slice(0, isSvc ? 21 : 27)}…` : n.label)}
                </text>
                <title>{`${n.type.replace(/_/g, " ")} · ${n.label}${n.detail ? `\n${n.detail}` : ""}`}</title>
              </g>
            );
          })}
        </svg>
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-mute" aria-label="Legend">
        {used.map((t) => (
          <li key={t} className="flex items-center gap-1.5">
            <svg width="26" height="8" aria-hidden>
              <line x1="0" y1="4" x2="26" y2="4" stroke={EDGE_STYLE[t].color} strokeWidth={EDGE_STYLE[t].width + 0.5} strokeDasharray={EDGE_STYLE[t].dash} />
            </svg>
            {EDGE_STYLE[t].label}
          </li>
        ))}
        {highlightPath && edges.some((e) => e.onPath) && (
          <li className="flex items-center gap-1.5"><svg width="26" height="8" aria-hidden><line x1="0" y1="4" x2="26" y2="4" stroke="#f87171" strokeWidth="3" /></svg>Likely propagation path</li>
        )}
      </ul>
    </div>
  );
}

export { healthColor };
