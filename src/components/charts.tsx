"use client";
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { fmtTime } from "./ui";
import type { RiskFactorContribution } from "@/lib/engine/types";

const axis = { stroke: "var(--line)", tick: { fill: "var(--mute)", fontSize: 12 } };
const tip = {
  contentStyle: { background: "var(--panel)", border: "1px solid var(--line)", borderRadius: 6, fontSize: 12 },
  labelFormatter: (v: unknown) => `${fmtTime(Number(v))} UTC`,
};
export const PALETTE = ["var(--accent)", "#fb923c", "var(--forecast)", "#34d399", "#f472b6", "#fbbf24"];

export function RiskTimelineChart({
  data,
  asOf,
  high,
  critical,
  forecast,
  height = 220,
  lines,
}: {
  data: { ts: number; [k: string]: number }[];
  asOf: number;
  high: number;
  critical: number;
  forecast?: { from: number; to: number; label: string } | null;
  height?: number;
  lines?: { key: string; label: string }[];
}) {
  const ls = lines ?? [{ key: "system", label: "System risk (max service)" }];
  const values = data.flatMap((d) => ls.map((line) => d[line.key])).filter(Number.isFinite);
  if (!values.length) return <p className="py-12 text-center text-mute">No risk observations for this selection.</p>;
  const peak = values.reduce((max, value) => Math.max(max, value), 0);
  return (
    <div
      role="img"
      aria-label={`Observed risk timeline for ${ls.map((l) => l.label).join(", ")}. Peak risk ${peak.toFixed(0)} of 100. Forecast shading marks a hypothetical window, not an observed outage.`}
    >
      <ResponsiveContainer width="100%" height={height}>
        <ComposedChart data={data} margin={{ top: 14, right: 20, bottom: 0, left: 0 }}>
          <CartesianGrid strokeDasharray="3 3" />
          <XAxis dataKey="ts" type="number" domain={["dataMin", "dataMax"]} tickFormatter={fmtTime} {...axis} />
          <YAxis domain={[0, 100]} width={35} {...axis} />
          <Tooltip {...tip} />
          <ReferenceLine
            y={high}
            stroke="#fb923c"
            strokeDasharray="4 4"
            label={{ value: "High", fill: "#fb923c", fontSize: 12, position: "insideTopLeft" }}
          />
          <ReferenceLine
            y={critical}
            stroke="#f87171"
            strokeDasharray="4 4"
            label={{ value: "Critical", fill: "#f87171", fontSize: 12, position: "insideTopLeft" }}
          />
          {forecast && (
            <ReferenceArea
              ifOverflow="extendDomain"
              x1={forecast.from}
              x2={forecast.to}
              fill="#a78bfa"
              fillOpacity={0.15}
              stroke="#a78bfa"
              strokeDasharray="3 3"
            />
          )}
          <ReferenceLine
            x={asOf}
            stroke="var(--accent)"
          />
          {ls.length > 1 && <Legend wrapperStyle={{ fontSize: 12 }} />}
          {ls.length === 1 && (
            <Area
              dataKey={ls[0].key}
              type="stepAfter"
              fill="var(--accent)"
              fillOpacity={0.1}
              stroke="none"
              tooltipType="none"
              isAnimationActive={false}
            />
          )}
          {ls.map((l, i) => (
            <Line
              key={l.key}
              type="stepAfter"
              dataKey={l.key}
              name={l.label}
              stroke={PALETTE[i % PALETTE.length]}
              strokeWidth={2}
              dot={false}
              isAnimationActive={false}
              connectNulls={false}
            />
          ))}
        </ComposedChart>
      </ResponsiveContainer>
      <div className="flex flex-wrap gap-x-4 gap-y-1 px-2 text-xs text-mute">
        <span><b className="text-accent">│</b> Cutoff {fmtTime(asOf)} UTC</span>
        {forecast && <span><b className="text-violet-300">┄</b> {forecast.label} {fmtTime(forecast.from)}–{fmtTime(forecast.to)} UTC</span>}
      </div>
    </div>
  );
}

export function MetricChart({
  series,
  height = 160,
  label,
  threshold,
  baseline,
  region,
}: {
  series: { t: number; v: number }[];
  height?: number;
  label: string;
  threshold?: number | null;
  baseline?: number | null;
  region?: { from: number; to: number } | null;
}) {
  const first = series[0]?.v;
  const last = series[series.length - 1]?.v;
  return (
    <div
      role="img"
      aria-label={`${label} over time: from ${first} to ${last}${threshold != null ? `, limit ${threshold}` : ""}`}
    >
      <ResponsiveContainer width="100%" height={height}>
        <LineChart data={series} margin={{ top: 6, right: 12, bottom: 0, left: -10 }}>
          <CartesianGrid strokeDasharray="3 3" />
          <XAxis dataKey="t" type="number" domain={["dataMin", "dataMax"]} tickFormatter={fmtTime} {...axis} />
          <YAxis domain={["auto", "auto"]} {...axis} />
          <Tooltip {...tip} />
          {region && <ReferenceArea x1={region.from} x2={region.to} fill="#f87171" fillOpacity={0.1} />}
          {threshold != null && (
            <ReferenceLine
              y={threshold}
              stroke="#f87171"
              strokeDasharray="4 4"
              label={{ value: "limit", fill: "#f87171", fontSize: 12 }}
            />
          )}
          {baseline != null && (
            <ReferenceLine
              y={baseline}
              stroke="#34d399"
              strokeDasharray="2 4"
              label={{ value: "baseline", fill: "#34d399", fontSize: 12 }}
            />
          )}
          <Line
            type="monotone"
            dataKey="v"
            name={label}
            stroke="var(--accent)"
            strokeWidth={2}
            dot={{ r: 2 }}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function ForecastChart({
  series,
  projection,
  threshold,
  label,
  asOf,
  height = 220,
}: {
  series: { t: number; v: number }[];
  projection: { t: number; v: number; lo: number; hi: number }[];
  threshold: number | null;
  label: string;
  asOf: number;
  height?: number;
}) {
  const rows = [
    ...series.map((p) => ({ t: p.t, obs: p.v }) as Record<string, number | number[] | undefined>),
    ...projection.map((p) => ({ t: p.t, proj: p.v, band: [Math.min(p.lo, p.hi), Math.max(p.lo, p.hi)] })),
  ];
  return (
    <div
      role="img"
      aria-label={`${label}: observed values (solid) and robust-trend projection with quartile-slope band (dashed). Projection is an estimate, not a certainty.`}
    >
      <ResponsiveContainer width="100%" height={height}>
        <ComposedChart data={rows} margin={{ top: 8, right: 12, bottom: 0, left: -10 }}>
          <CartesianGrid strokeDasharray="3 3" />
          <XAxis dataKey="t" type="number" domain={["dataMin", "dataMax"]} tickFormatter={fmtTime} {...axis} />
          <YAxis domain={["auto", "auto"]} {...axis} />
          <Tooltip {...tip} />
          <Legend wrapperStyle={{ fontSize: 12 }} />
          {threshold != null && (
            <ReferenceLine
              y={threshold}
              stroke="#f87171"
              strokeDasharray="4 4"
              label={{ value: "threshold", fill: "#f87171", fontSize: 12 }}
            />
          )}
          <ReferenceLine x={asOf} stroke="var(--accent)" strokeDasharray="2 3" />
          <Area
            dataKey="band"
            name="Uncertainty band (Q1–Q3 slope)"
            stroke="none"
            fill="#a78bfa"
            fillOpacity={0.18}
            isAnimationActive={false}
            connectNulls
          />
          <Line
            dataKey="obs"
            name={`Observed ${label}`}
            stroke="#38bdf8"
            strokeWidth={2}
            dot={{ r: 2 }}
            isAnimationActive={false}
            connectNulls
          />
          <Line
            dataKey="proj"
            name="Forecast (median slope)"
            stroke="#a78bfa"
            strokeWidth={2}
            strokeDasharray="5 4"
            dot={false}
            isAnimationActive={false}
            connectNulls
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

export function FactorBars({ factors }: { factors: RiskFactorContribution[] }) {
  const max = Math.max(...factors.map((f) => f.weight), 1);
  return (
    <ul className="space-y-2" aria-label="Risk factor contributions">
      {factors.map((f) => (
        <li key={f.key}>
          <div className="flex items-baseline justify-between text-sm">
            <span>
              {f.name} <span className="text-mute">(weight {f.weight}%)</span>
            </span>
            <span className="tabnum font-medium">+{f.contribution.toFixed(1)} pts</span>
          </div>
          <div
            className="relative mt-0.5 h-2 rounded bg-line"
            title={`${Math.round(f.value * 100)}% of the factor's maximum`}
          >
            <div
              className="absolute inset-y-0 left-0 rounded bg-line"
              style={{ width: `${(f.weight / max) * 100}%`, background: "var(--line)" }}
            />
            <div
              className="absolute inset-y-0 left-0 rounded bg-sky-400"
              style={{ width: `${(f.contribution / max) * 100}%` }}
            />
          </div>
          <p className="mt-0.5 text-xs text-mute">{f.note}</p>
        </li>
      ))}
    </ul>
  );
}
