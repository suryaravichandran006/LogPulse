"use client";
import { useMemo, useRef, useState, useEffect, useId } from "react";
import type { EdgeType, GraphEdge, GraphNode } from "@/lib/engine/types";
import { healthColor, inputCls, Btn } from "./ui";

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

const SEV_FILL: Record<string, string> = {
  info: "#0ea5e9",
  low: "#34d399",
  medium: "#fbbf24",
  high: "#fb923c",
  critical: "#f87171",
};

export interface LaidNode extends GraphNode {
  x: number;
  y: number;
  w: number;
  h: number;
  health?: string;
}

const NODE_SYMBOL: Record<GraphNode["type"], string> = {
  service: "●", infrastructure: "▣", metric_anomaly: "∿", log_event: "≣",
  hypothesis: "◆", incident: "!", recommendation: "➜", deployment: "⇪",
};

function labelLines(label: string, width = 29): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of label.split(/\s+/u)) {
    const parts = word.match(new RegExp(".{1," + width + "}", "gu")) ?? [];
    for (const part of parts) {
      if (line && line.length + part.length + 1 > width) { lines.push(line); line = ""; }
      line = line ? line + " " + part : part;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export function layoutGraph(nodes: GraphNode[], edges: GraphEdge[]): { nodes: LaidNode[]; width: number; height: number } {
  const onlyServices = nodes.every((n) => n.type === "service" || n.type === "infrastructure");
  const tiers = new Map<string, number>();
  if (onlyServices) {
    const ids = new Set(nodes.map((n) => n.id));
    const dependencies = edges.filter((e) => e.type === "depends_on" && ids.has(e.source) && ids.has(e.target));
    const pending = new Set(ids);
    while (pending.size) {
      const ready = [...pending].filter((id) => !dependencies.some((e) => e.target === id && pending.has(e.source)));
      // Cycles retain their real edge direction. Break only the ordering cycle.
      for (const id of ready.length ? ready : [[...pending].sort()[0]]) {
        pending.delete(id);
        tiers.set(id, Math.max(0, ...dependencies.filter((e) => e.target === id && tiers.has(e.source)).map((e) => tiers.get(e.source)! + 1)));
      }
    }
  }
  const lanes = new Map<number, GraphNode[]>();
  for (const n of nodes) {
    const rank = onlyServices ? tiers.get(n.id) ?? 0 : n.type === "service" || n.type === "infrastructure" ? 0
      : n.type === "metric_anomaly" || n.type === "log_event" || n.type === "deployment" ? 1
      : n.type === "hypothesis" ? 2 : n.type === "incident" ? 3 : 4;
    lanes.set(rank, [...(lanes.get(rank) ?? []), n]);
  }
  const laid: LaidNode[] = [];
  let maxY = 0;
  [...lanes.entries()].sort(([a], [b]) => a - b).forEach(([, lane], col) => {
    let y = 28;
    lane.sort((a, b) => (a.service ?? "").localeCompare(b.service ?? "") || a.label.localeCompare(b.label));
    for (const n of lane) {
      const h = 36 + labelLines(n.label).length * 16 + (onlyServices && n.detail ? 16 : 0);
      laid.push({ ...n, x: 24 + col * 292, y, w: 232, h });
      y += h + 24;
    }
    maxY = Math.max(maxY, y);
  });
  return { nodes: laid, width: Math.max(280, lanes.size * 292 - 12), height: Math.max(180, maxY) };
}

export function GraphView({
  nodes,
  edges: allEdges,
  selectedId,
  onSelect,
  highlightPath = true,
  height = 520,
  nodeFill,
}: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  selectedId?: string | null;
  onSelect?: (id: string | null) => void;
  highlightPath?: boolean;
  height?: number;
  nodeFill?: (n: GraphNode) => string | undefined;
}) {
  const markerId = useId();
  const [relation, setRelation] = useState("");
  const [zoom, setZoom] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [size, setSize] = useState({ width: 760, height });
  const canvas = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const edges = useMemo(() => allEdges.filter((e) => !relation || e.type === relation), [allEdges, relation]);
  useEffect(() => {
    const el = canvas.current!;
    const observer = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const lay = useMemo(() => layoutGraph(nodes, allEdges), [nodes, allEdges]);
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
  const used = Array.from(new Set(allEdges.map((e) => e.type)));
  const fit = Math.min(1, size.width / lay.width, size.height / lay.height);
  const scale = zoom ?? Math.max(0.76, fit);
  function focus(id: string) {
    const n = pos.get(id);
    if (!n) return;
    onSelect?.(n.id);
    setZoom(1);
    requestAnimationFrame(() =>
      canvas.current?.scrollTo({ left: n.x + n.w / 2 - size.width / 2, top: n.y + n.h / 2 - size.height / 2 }),
    );
  }
  const results = query.trim() ? lay.nodes.filter((n) => n.label.toLowerCase().includes(query.trim().toLowerCase())) : [];
  return (
    <div ref={frame} className="graph">
      <div className="mb-3 flex flex-wrap gap-2">
        <input
          className={inputCls + " w-36"}
          placeholder="Find node"
          aria-label="Find node"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && results[0]) focus(results[0].id);
          }}
        />
        <select
          className={inputCls + " max-w-44"}
          value={relation}
          aria-label="Relationship"
          onChange={(e) => setRelation(e.target.value)}
        >
          <option value="">All edges</option>
          {used.map((t) => (
            <option key={t} value={t}>
              {EDGE_STYLE[t].label}
            </option>
          ))}
        </select>
        <Btn title="Zoom out" onClick={() => setZoom(Math.max(0.15, scale / 1.25))}>
          −
        </Btn>
        <Btn title="Zoom in" onClick={() => setZoom(Math.min(3, scale * 1.25))}>
          +
        </Btn>
        <Btn onClick={() => setZoom(fit)}>Fit</Btn>
        <Btn
          onClick={() => {
            setQuery("");
            setZoom(null);
            setRelation("");
            onSelect?.(null);
            canvas.current?.scrollTo(0, 0);
          }}
        >
          Reset
        </Btn>
        <Btn onClick={() => (document.fullscreenElement ? document.exitFullscreen() : frame.current?.requestFullscreen())}>
          Full screen
        </Btn>
      </div>
      {query && (
        <div className="mb-2 flex max-h-32 flex-wrap gap-2 overflow-auto">
          {results.length
            ? results.map((n) => (
                <Btn key={n.id} onClick={() => focus(n.id)}>
                  {n.label}
                </Btn>
              ))
            : "No matching nodes"}
        </div>
      )}
      <div className="relative">
        <div
          ref={canvas}
          className="canvas"
          style={{ height }}
          onPointerDown={(e) => {
            if (e.pointerType !== "mouse" || e.button !== 0 || (e.target as Element).closest("[role=button]")) return;
            const el = e.currentTarget;
            el.setPointerCapture(e.pointerId);
            drag.current = { x: el.scrollLeft + e.clientX, y: el.scrollTop + e.clientY };
          }}
          onPointerMove={(e) => {
            if (drag.current) e.currentTarget.scrollTo(drag.current.x - e.clientX, drag.current.y - e.clientY);
          }}
          onLostPointerCapture={() => (drag.current = null)}
        >
          <svg
            style={{ flexShrink: 0, margin: "auto" }}
            width={lay.width * scale}
            height={lay.height * scale}
            viewBox={`0 0 ${lay.width} ${lay.height}`}
            role="group"
            aria-label={`Graph with ${nodes.length} nodes and ${edges.length} relationships`}
            onClick={() => onSelect?.(null)}
          >
            <defs>
              {Object.entries(EDGE_STYLE).map(([k, s]) => (
                <marker
                  key={k}
                  id={`${markerId}-arr-${k}`}
                  viewBox="0 0 10 10"
                  refX="9"
                  refY="5"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" fill={s.color} />
                </marker>
              ))}
            </defs>
            {edges.map((e) => {
              const a = pos.get(e.source);
              const b = pos.get(e.target);
              if (!a || !b) return null;
              const st = EDGE_STYLE[e.type];
              const sameLane = a.x === b.x;
              const forward = a.x < b.x;
              const sx = sameLane || forward ? a.x + a.w : a.x;
              const sy = a.y + a.h / 2;
              const ex = sameLane || !forward ? b.x + b.w + 2 : b.x - 2;
              const ey = b.y + b.h / 2;
              const bend = sameLane ? Math.max(sx, ex) + 17 : (sx + ex) / 2;
              const dim = selectedId && e.source !== selectedId && e.target !== selectedId;
              const path = highlightPath && e.onPath;
              return (
                <g key={e.id} opacity={dim ? 0.12 : 1}>
                  <path
                    d={`M ${sx} ${sy} C ${bend} ${sy}, ${bend} ${ey}, ${ex} ${ey}`}
                    fill="none"
                    stroke={path ? "#f87171" : st.color}
                    strokeWidth={path ? 3 : st.width}
                    strokeDasharray={e.inferred ? "6 4" : st.dash}
                    markerEnd={`url(#${markerId}-arr-${e.type})`}
                  >
                    <title>{`${st.label}${e.label ? ` — ${e.label}` : ""}${e.inferred ? " (inferred)" : ""}`}</title>
                  </path>

                </g>
              );
            })}
            {lay.nodes.map((n) => {
              const sel = n.id === selectedId;
              const dim = selectedId && !neighbors.has(n.id);
              const isSvc = n.type === "service" || n.type === "infrastructure";
              const fill =
                nodeFill?.(n) ??
                (n.severity
                  ? SEV_FILL[n.severity]
                  : n.type === "hypothesis"
                    ? "#a78bfa"
                    : n.type === "recommendation"
                      ? "#60a5fa"
                      : n.type === "deployment"
                        ? "#22d3ee"
                        : n.type === "incident"
                          ? "#f87171"
                          : "#64748b");
              return (
                <g
                  key={n.id}
                  transform={`translate(${n.x},${n.y})`}
                  opacity={dim ? 0.48 : 1}
                  style={{ cursor: "pointer" }}
                  tabIndex={0}
                  role="button"
                  aria-label={`${n.type.replace(/_/g, " ")}: ${n.label}`}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onSelect?.(n.id);
                  }}
                  aria-pressed={sel}
                  onKeyDown={(ev) => {
                    if (ev.key === "Enter" || ev.key === " ") {
                      ev.preventDefault();
                      onSelect?.(n.id);
                    }
                  }}
                >
                  <rect
                    width={n.w}
                    height={n.h}
                    rx={isSvc ? 6 : 4}
                    fill="var(--panel)"
                    stroke={sel ? "var(--accent)" : fill}
                    strokeWidth={sel ? 3 : isSvc ? 2 : 1.2}
                    strokeDasharray={n.type === "infrastructure" ? "5 3" : undefined}
                  />
                  <text x={14} y={20} fontSize={11} fill={fill} aria-hidden>{NODE_SYMBOL[n.type]}</text>
                  <text x={32} y={20} fontSize={10} fill="var(--mute)">
                    {n.type.replace(/_/g, " ").toUpperCase()}
                  </text>
                  <text x={14} y={39} fontSize={12} fill="var(--ink)" fontWeight={600}>
                    {labelLines(n.label).map((line, i) => (
                      <tspan key={i} x={14} dy={i === 0 ? 0 : 16}>{line}</tspan>
                    ))}
                  </text>
                  {isSvc && nodeFill && n.detail && (
                    <text x={14} y={n.h - 10} fontSize={11} fill="var(--mute)">{n.detail.replace("_", " ")}</text>
                  )}
                  <title>{`${n.type.replace(/_/g, " ")} · ${n.label}${n.detail ? `\n${n.detail}` : ""}`}</title>
                </g>
              );
            })}
          </svg>
        </div>
        {(lay.width * scale > size.width || lay.height * scale > size.height) && (
          <svg
            className="absolute right-3 bottom-3 rounded border border-line bg-panel"
            width="116"
            height="80"
            viewBox={`0 0 ${lay.width} ${lay.height}`}
            aria-label="Node overview"
          >
            {lay.nodes.map((n) => (
              <rect
                key={n.id}
                x={n.x}
                y={n.y}
                width={n.w}
                height={n.h}
                fill={selectedId === n.id ? "var(--accent)" : "var(--mute)"}
                onClick={() => focus(n.id)}
                style={{ cursor: "pointer" }}
              />
            ))}
          </svg>
        )}
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-mute" aria-label="Legend">
        {used.map((t) => (
          <li key={t} className="flex items-center gap-1.5">
            <svg width="26" height="8" aria-hidden>
              <line
                x1="0"
                y1="4"
                x2="26"
                y2="4"
                stroke={EDGE_STYLE[t].color}
                strokeWidth={EDGE_STYLE[t].width + 0.5}
                strokeDasharray={EDGE_STYLE[t].dash}
              />
            </svg>
            {EDGE_STYLE[t].label}
          </li>
        ))}
        {highlightPath && edges.some((e) => e.onPath) && (
          <li className="flex items-center gap-1.5">
            <svg width="26" height="8" aria-hidden>
              <line x1="0" y1="4" x2="26" y2="4" stroke="#f87171" strokeWidth="3" />
            </svg>
            Likely propagation path
          </li>
        )}
      </ul>
    </div>
  );
}

export { healthColor };
