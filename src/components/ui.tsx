"use client";
import clsx from "clsx";
import { AlertOctagon, AlertTriangle, CheckCircle2, CircleHelp, Info, Loader2, ShieldAlert } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { AnomalySeverity, HealthStatus, RiskClass } from "@/lib/engine/types";

export const cx = clsx;

function readCsrfCookie(): string | null {
  if (typeof document === "undefined") return null;
  const m = document.cookie.match(/(?:^|;\s*)lp_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const csrf = readCsrfCookie();
    if (csrf && !headers["X-CSRF-Token"] && !headers["x-csrf-token"]) {
      headers["X-CSRF-Token"] = csrf;
    }
  }
  const res = await fetch(path, { ...init, headers });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const d = data?.error?.details as string[] | undefined;
    throw new Error(`${data?.error?.message ?? `Request failed (${res.status})`}${d ? `: ${d.join("; ")}` : ""}`);
  }
  return data as T;
}

const p2 = (n: number) => String(n).padStart(2, "0");
export const fmtTime = (ms: number | null | undefined) =>
  ms == null ? "—" : `${p2(new Date(ms).getUTCHours())}:${p2(new Date(ms).getUTCMinutes())}`;
export const fmtDT = (ms: number | null | undefined) =>
  ms == null ? "—" : `${new Date(ms).toISOString().slice(0, 10)} ${fmtTime(ms)} UTC`;
export const fmtMin = (m: number | null | undefined) =>
  m == null ? "n/a" : `${m >= 0 ? "" : "−"}${Math.abs(m).toFixed(0)} min`;
export const pctf = (x: number | null | undefined, d = 1) => (x == null ? "n/a" : `${(x * 100).toFixed(d)}%`);

export const SEV: Record<string, { cls: string; label: string; Icon: typeof Info }> = {
  info: { cls: "border-sky-500/40 bg-sky-500/10 text-sky-300", label: "Info", Icon: Info },
  low: { cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300", label: "Low", Icon: CheckCircle2 },
  moderate: { cls: "border-amber-500/40 bg-amber-500/10 text-amber-300", label: "Moderate", Icon: AlertTriangle },
  medium: { cls: "border-amber-500/40 bg-amber-500/10 text-amber-300", label: "Medium", Icon: AlertTriangle },
  high: { cls: "border-orange-500/40 bg-orange-500/10 text-orange-300", label: "High", Icon: ShieldAlert },
  critical: { cls: "border-red-500/50 bg-red-500/10 text-red-300", label: "Critical", Icon: AlertOctagon },
};

export function SeverityBadge({ sev }: { sev: AnomalySeverity | RiskClass | string }) {
  const s = SEV[sev] ?? SEV.info;
  return (
    <span
      className={cx("inline-flex items-center whitespace-nowrap gap-1 rounded-full px-2 py-1 text-xs font-medium", s.cls)}
      title={`Severity: ${s.label}`}
    >
      <s.Icon className="h-3 w-3" aria-hidden /> {s.label}
    </span>
  );
}

export function RiskBadge({ cls, score }: { cls: RiskClass; score?: number }) {
  const s = SEV[cls];
  return (
    <span
      className={cx(
        "tabnum inline-flex items-center whitespace-nowrap gap-1 rounded-full px-2 py-1 text-xs font-medium",
        s.cls,
      )}
      title="Heuristic risk score 0–100 (not a probability)"
    >
      <s.Icon className="h-3 w-3" aria-hidden /> {s.label}
      {score !== undefined && <span className="opacity-80">· {score.toFixed(0)}</span>}
    </span>
  );
}

const HEALTH: Record<HealthStatus, { cls: string; label: string; Icon: typeof Info }> = {
  healthy: { cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300", label: "Healthy", Icon: CheckCircle2 },
  degraded: { cls: "border-amber-500/40 bg-amber-500/10 text-amber-300", label: "Degraded", Icon: AlertTriangle },
  at_risk: { cls: "border-orange-500/40 bg-orange-500/10 text-orange-300", label: "At risk", Icon: ShieldAlert },
  critical: { cls: "border-red-500/50 bg-red-500/10 text-red-300", label: "Critical", Icon: AlertOctagon },
  unknown: { cls: "border-slate-500/40 bg-slate-500/10 text-slate-300", label: "Unknown", Icon: CircleHelp },
};
export const healthColor: Record<HealthStatus, string> = {
  healthy: "#34d399",
  degraded: "#fbbf24",
  at_risk: "#fb923c",
  critical: "#f87171",
  unknown: "#64748b",
};
export function HealthBadge({ status }: { status: HealthStatus }) {
  const h = HEALTH[status];
  return (
    <span
      className={cx("inline-flex items-center whitespace-nowrap gap-1 rounded-full px-2 py-1 text-xs font-medium", h.cls)}
      title={status === "unknown" ? "No usable telemetry or baseline: not assumed healthy" : undefined}
    >
      <h.Icon className="h-3 w-3" aria-hidden /> {h.label}
    </span>
  );
}

export function Card({
  title,
  subtitle,
  actions,
  children,
  className,
  id,
}: {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} className={cx("surface", className)}>
      {(title || actions) && (
        <header className="flex flex-wrap items-center justify-between gap-2 px-5 pt-5">
          <div>
            <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
            {subtitle && <p className="text-xs text-mute">{subtitle}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className="p-5">{children}</div>
    </section>
  );
}

export function PageHeader({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-[28px] font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-0.5 max-w-3xl text-sm text-mute">{subtitle}</p>}
      </div>
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

export function Stat({
  label,
  value,
  sub,
  tone,
  hint,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: string;
  hint?: string;
}) {
  return (
    <div className="surface metric p-5" title={hint}>
      <div className="text-xs uppercase tracking-wide text-mute">{label}</div>
      <div className={cx("tabnum my-1 text-[28px] capitalize font-semibold", tone)}>{value}</div>
      {sub && <div className="mt-0.5 text-xs text-mute">{sub}</div>}
    </div>
  );
}

export function Empty({ title, hint, children }: { title: string; hint?: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-1 rounded-md border border-dashed border-line px-4 py-8 text-center">
      <span className="mark mb-2" aria-hidden />
      <p className="text-base font-medium">{title}</p>
      {hint && <p className="max-w-md text-sm text-mute">{hint}</p>}
      {children}
    </div>
  );
}

export function Spinner({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 p-6 text-mute" role="status">
      <span className="mark" aria-hidden />
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {label}
    </div>
  );
}

export function Btn({
  children,
  onClick,
  variant = "default",
  disabled,
  type = "button",
  title,
  className,
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: "default" | "primary" | "danger" | "ghost";
  disabled?: boolean;
  type?: "button" | "submit";
  title?: string;
  className?: string;
}) {
  const v = {
    default: "border-line bg-panel2 hover:border-accent/60",
    primary: "primary",
    danger: "border-red-500/50 bg-red-500/10 text-red-300 hover:bg-red-500/20",
    ghost: "border-transparent hover:bg-panel2",
  }[variant];
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      className={cx("action font-medium transition disabled:cursor-not-allowed disabled:opacity-50", v, className)}
    >
      {children}
    </button>
  );
}

export function Bar({ value, color = "#38bdf8", label }: { value: number; color?: string; label?: string }) {
  return (
    <div
      className="h-1.5 w-full rounded bg-line"
      role="progressbar"
      aria-valuenow={Math.round(value * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
    >
      <div className="h-full rounded" style={{ width: `${Math.min(100, Math.max(0, value * 100))}%`, background: color }} />
    </div>
  );
}

export function Tip({ text, children }: { text: string; children: ReactNode }) {
  return (
    <span title={text} className="cursor-help underline decoration-dotted decoration-mute underline-offset-2">
      {children}
    </span>
  );
}

export const inputCls = "field text-ink placeholder:text-mute focus:border-accent";

export function Disclosure({ children, tone = "info" }: { children: ReactNode; tone?: "info" | "warn" }) {
  return (
    <div
      className={cx(
        "rounded border px-3 py-2 text-sm",
        tone === "warn"
          ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
          : "border-sky-500/30 bg-sky-500/5 text-sky-200",
      )}
    >
      {children}
    </div>
  );
}

export function Sections({ labels, children }: { labels: string[]; children: ReactNode[] }) {
  const [active, setActive] = useState(0);
  return (
    <>
      <div className="switches" role="group" aria-label="Sections">
        {labels.map((label, i) => (
          <button key={label} aria-pressed={active === i} onClick={() => setActive(i)}>
            {label}
          </button>
        ))}
      </div>
      <div key={active} className="space-y-4">
        {children[active]}
      </div>
    </>
  );
}
