"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { Activity, Bell, BookOpenCheck, Bot, Cpu, Database, FlaskConical, Gauge, GitBranch, KeyRound, LogOut, Menu, Moon, Network, PlayCircle, ScrollText, Search, Settings, ShieldCheck, Siren, Sun, TrendingUp, X } from "lucide-react";
import { AppProvider, useApp } from "./AppProvider";
import { Btn, Card, Spinner, api, cx, fmtDT, fmtTime, SeverityBadge, inputCls } from "./ui";
import type { Evidence, LogEvent } from "@/lib/engine/types";
import { MetricChart } from "./charts";

const NAV = [
  { href: "/", label: "Overview", Icon: Gauge },
  { href: "/incidents", label: "Incident Center", Icon: Siren },
  { href: "/predictive", label: "Predictive Intelligence", Icon: TrendingUp },
  { href: "/root-cause", label: "Root Cause Explorer", Icon: GitBranch },
  { href: "/topology", label: "Service Topology", Icon: Network },
  { href: "/logs", label: "Log Explorer", Icon: ScrollText },
  { href: "/replay", label: "Incident Replay", Icon: PlayCircle },
  { href: "/advisor", label: "AI Advisor", Icon: Bot },
  { href: "/agents", label: "Agent Activity", Icon: Cpu },
  { href: "/evaluation", label: "Model Evaluation", Icon: FlaskConical },
  { href: "/data", label: "Data Sources", Icon: Database },
  { href: "/settings", label: "Settings", Icon: Settings },
];

function LoginScreen() {
  const { login, demoLogin, demoAuthEnabled, oidcEnabled } = useApp();
  const [email, setEmail] = useState("admin@logpulse.local");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await login(email, password);
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const quick = async (role: "admin" | "sre" | "analyst" | "viewer" | "sandbox") => {
    setBusy(true);
    setErr(null);
    try {
      await demoLogin(role);
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-app p-4">
      <div className="w-full max-w-xl space-y-4">
        <div className="flex items-center gap-3">
          <div className="grid h-10 w-10 place-items-center rounded-md bg-accent/20 text-accent"><BookOpenCheck className="h-5 w-5" /></div>
          <div>
            <h1 className="text-xl font-semibold">LogPulse AI</h1>
            <p className="text-[12px] text-mute">Enterprise Predictive Incident Intelligence · RBAC & Multi-Tenant Session Sign-In</p>
          </div>
        </div>
        <Card title="Sign in with organization credentials">
          <form className="space-y-3" onSubmit={submit}>
            {err && <div className="rounded border border-red-500/40 bg-red-500/10 p-2 text-[12px] text-red-200" role="alert">{err}</div>}
            <label className="block text-[12px]">
              <span className="text-mute">Email</span>
              <input className={cx(inputCls, "mt-0.5 w-full")} type="email" value={email} onChange={(e) => setEmail(e.target.value)} required aria-label="Email" />
            </label>
            <label className="block text-[12px]">
              <span className="text-mute">Password</span>
              <input className={cx(inputCls, "mt-0.5 w-full")} type="password" value={password} onChange={(e) => setPassword(e.target.value)} required aria-label="Password" placeholder="Enter password" />
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <Btn type="submit" variant="primary" disabled={busy}><KeyRound className="h-3.5 w-3.5" /> Sign in</Btn>
              {oidcEnabled && (
                <Btn type="button" onClick={() => { window.location.assign(`${window.location.origin}/api/v1/auth/oidc/start`); }}><ShieldCheck className="h-3.5 w-3.5" /> Sign in with SSO (OIDC)</Btn>
              )}
            </div>
          </form>
        </Card>
        {demoAuthEnabled && (
          <Card title="Demo role quick sign-in (RBAC & tenant isolation)" subtitle="Available because LOGPULSE_AUTH_MODE=demo. Disabled in enforced production mode.">
            <div className="grid gap-2 sm:grid-cols-2">
              {([
                ["admin", "Admin (org-default)", "Full settings, RBAC, audit & retention"],
                ["sre", "SRE (org-default)", "Workflow, approvals & simulations"],
                ["analyst", "Analyst (org-default)", "Upload, advisor, evaluation & notes"],
                ["viewer", "Viewer (org-default)", "Read-only dashboards & exports"],
                ["sandbox", "Sandbox Admin (org-sandbox)", "Isolated secondary tenant org"],
              ] as const).map(([r, label, desc]) => (
                <button key={r} disabled={busy} onClick={() => quick(r)} className="rounded border border-line bg-panel2 p-2 text-left text-[12px] hover:border-accent">
                  <div className="font-medium text-accent">{label}</div>
                  <div className="text-[11px] text-mute">{desc}</div>
                </button>
              ))}
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}

function Header({ onMenu }: { onMenu: () => void }) {
  const { datasets, datasetId, setDatasetId, analysis, loading, error, theme, toggleTheme, replayActive, setAsOf, user, org, logout } = useApp();
  const router = useRouter();
  const [q, setQ] = useState("");
  const ds = datasets.find((d) => d.id === datasetId);
  const alerts = analysis ? analysis.incidents.filter((i) => i.riskScore >= 25 && i.active).length : 0;
  const isLogHub = datasetId.startsWith("loghub-");
  const mode = ds?.kind === "upload" ? "Uploaded dataset" : isLogHub ? "LogHub benchmark" : replayActive ? "Historical replay" : "Demo · synthetic data";
  return (
    <header className="sticky top-0 z-30 flex flex-wrap items-center gap-2 border-b border-line bg-panel/95 px-3 py-2 backdrop-blur">
      <button className="rounded p-1 hover:bg-panel2 lg:hidden" onClick={onMenu} aria-label="Open navigation">
        <Menu className="h-5 w-5" />
      </button>
      <label className="flex items-center gap-1.5 text-[11px] text-mute">
        Dataset
        <select className={cx(inputCls, "max-w-56")} value={datasetId} onChange={(e) => setDatasetId(e.target.value)} aria-label="Dataset selector">
          <optgroup label="Synthetic demo scenarios">
            {datasets.filter((d) => d.kind === "demo" && d.synthetic).map((d) => (
              <option key={d.id} value={d.id}>{d.name}</option>
            ))}
          </optgroup>
          {datasets.some((d) => d.kind === "demo" && !d.synthetic) && (
            <optgroup label="LogHub public benchmarks">
              {datasets.filter((d) => d.kind === "demo" && !d.synthetic).map((d) => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </optgroup>
          )}
          {datasets.some((d) => d.kind === "upload") && (
            <optgroup label="Uploaded datasets (tenant-scoped)">
              {datasets.filter((d) => d.kind === "upload").map((d) => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </optgroup>
          )}
        </select>
      </label>
      <span className={cx("rounded border px-2 py-0.5 text-[11px] font-medium", replayActive ? "border-violet-400/50 bg-violet-500/10 text-violet-300" : ds?.kind === "upload" || isLogHub ? "border-sky-400/50 bg-sky-500/10 text-sky-300" : "border-amber-400/50 bg-amber-500/10 text-amber-300")} title="LogPulse analyses historical telemetry only; nothing here is live production data.">
        {mode} · historical, not live
      </span>
      {analysis && (
        <div className="tabnum hidden text-[11px] text-mute md:block" title="All times UTC. The analytics only see data completed at or before this time.">
          Analysis time <b className="text-ink">{fmtDT(analysis.asOfMs)}</b> · range {fmtTime(analysis.rangeStart)}–{fmtTime(analysis.rangeEnd)}
          {analysis.asOfMs < analysis.rangeEnd && (
            <button className="ml-2 rounded border border-line px-1.5 py-0.5 text-ink hover:border-accent" onClick={() => setAsOf("end")}>Jump to end</button>
          )}
        </div>
      )}
      <form className="ml-auto flex items-center gap-1" onSubmit={(e) => { e.preventDefault(); if (q.trim()) router.push(`/logs?q=${encodeURIComponent(q.trim())}`); }} role="search">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-mute" aria-hidden />
          <input className={cx(inputCls, "w-44 pl-7")} placeholder="Search logs (service:db severity:error)" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Global log search" />
        </div>
      </form>
      <div className="flex items-center gap-1 text-[11px]" role="status" aria-live="polite">
        {loading ? <span className="flex items-center gap-1 text-accent"><Activity className="pulse-dot h-3.5 w-3.5" /> Analysing…</span> : error ? <span className="text-red-300">Error</span> : <span className="text-emerald-300" title={analysis?.run.runId}>● {analysis?.run.status === "partial" ? "Partial" : "Analysis complete"}</span>}
      </div>
      <Link href="/incidents" className="relative rounded p-1.5 hover:bg-panel2" aria-label={`${alerts} active incident(s) with elevated risk`} title={`${alerts} active incident candidate(s) with risk ≥ 25`}>
        <Bell className="h-4 w-4" />
        {alerts > 0 && <span className="tabnum absolute -right-0.5 -top-0.5 rounded-full bg-red-500 px-1 text-[9px] font-bold text-white">{alerts}</span>}
      </Link>
      <button className="rounded p-1.5 hover:bg-panel2" onClick={toggleTheme} aria-label="Toggle light/dark theme">
        {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
      </button>
      {user && (
        <div className="flex items-center gap-1.5 rounded border border-line bg-panel2 px-2 py-0.5 text-[11px]" title={`${user.email} · ${org?.name ?? user.orgId}`}>
          <span className="font-medium uppercase text-accent">{user.role}</span>
          <span className="hidden text-mute xl:inline">· {org?.slug ?? user.orgId}</span>
          <button onClick={() => logout()} className="ml-1 rounded p-0.5 text-mute hover:text-red-300" aria-label="Sign out" title="Sign out">
            <LogOut className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </header>
  );
}

function EvidenceModal() {
  const { evidenceId, openEvidence, url } = useApp();
  const router = useRouter();
  const [data, setData] = useState<{ id: string; evidence: Evidence; events: LogEvent[] } | null>(null);
  const [err, setErr] = useState<{ id: string; message: string } | null>(null);
  useEffect(() => {
    if (!evidenceId) return;
    let active = true;
    api<{ evidence: Evidence; events: LogEvent[] }>(url(`evidence/${encodeURIComponent(evidenceId)}`))
      .then((d) => { if (active) { setData({ id: evidenceId, ...d }); setErr(null); } })
      .catch((e) => { if (active) { setErr({ id: evidenceId, message: e.message }); setData(null); } });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [evidenceId]);
  const activeData = data?.id === evidenceId ? data : null;
  const activeErr = err?.id === evidenceId ? err.message : null;
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && openEvidence(null);
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [openEvidence]);
  if (!evidenceId) return null;
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50" onClick={() => openEvidence(null)} role="dialog" aria-modal="true" aria-label="Evidence details">
      <div className="h-full w-full max-w-2xl overflow-y-auto border-l border-line bg-panel p-4" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-start justify-between gap-2">
          <div>
            <div className="text-[11px] uppercase tracking-wide text-mute">Evidence · {activeData?.evidence.kind.replace(/_/g, " ")}</div>
            <h2 className="text-base font-semibold">{activeData?.evidence.title ?? evidenceId}</h2>
          </div>
          <button onClick={() => openEvidence(null)} className="rounded p-1 hover:bg-panel2" aria-label="Close"><X className="h-4 w-4" /></button>
        </div>
        {activeErr && <p className="text-red-300">{activeErr}</p>}
        {!activeData && !activeErr && <Spinner />}
        {activeData && (
          <div className="space-y-3">
            <p className="text-[13px]">{activeData.evidence.summary}</p>
            {activeData.evidence.series && activeData.evidence.series.length > 1 && <MetricChart series={activeData.evidence.series} height={170} label={activeData.evidence.metric ?? "metric"} />}
            <div>
              <div className="mb-1 text-[11px] uppercase tracking-wide text-mute">Raw supporting log events ({activeData.events.length}) — secrets redacted, rendered as plain text</div>
              {activeData.events.length === 0 && <p className="text-[12px] text-mute">No raw events attached (metric-window or forecast evidence).</p>}
              <ul className="space-y-1">
                {activeData.events.map((e) => (
                  <li key={e.event_id} className="rounded border border-line bg-panel2 p-2 font-mono text-[11px]">
                    <div className="flex flex-wrap items-center gap-2 text-mute">
                      <span>{e.event_id}</span><span>{fmtDT(e.timestamp)}</span><span className="text-ink">{e.service_name}</span><SeverityBadge sev={e.severity === "warn" ? "medium" : e.severity === "fatal" ? "critical" : e.severity === "error" ? "high" : "info"} />
                      {e.trace_id && <span>trace {e.trace_id.slice(0, 8)}</span>}
                    </div>
                    <div className="mt-1 whitespace-pre-wrap break-words">{e.message}</div>
                  </li>
                ))}
              </ul>
            </div>
            <div className="flex gap-2">
              <Btn onClick={() => { openEvidence(null); router.push(`/advisor?q=${encodeURIComponent(`Show evidence supporting this prediction (${activeData.evidence.title})`)}`); }}><Bot className="h-3.5 w-3.5" /> Ask advisor</Btn>
              {activeData.events[0] && <Btn onClick={() => { openEvidence(null); router.push(`/logs?q=${encodeURIComponent(`service:${activeData.events[0].service_name}`)}`); }}><ScrollText className="h-3.5 w-3.5" /> Open in Log Explorer</Btn>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Frame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { user, authChecked, error, analysis, loading } = useApp();
  const [openPath, setOpenPath] = useState<string | null>(null);
  const open = openPath === pathname;

  if (!authChecked) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-app">
        <Spinner label="Checking authenticated session…" />
      </div>
    );
  }
  if (!user) return <LoginScreen />;

  return (
    <div className="flex min-h-screen">
      <aside className={cx("fixed inset-y-0 left-0 z-40 w-56 shrink-0 border-r border-line bg-panel transition-transform lg:static lg:translate-x-0", open ? "translate-x-0" : "-translate-x-full")} aria-label="Primary navigation">
        <div className="flex items-center gap-2 border-b border-line px-3 py-3">
          <div className="grid h-7 w-7 place-items-center rounded bg-accent/20 text-accent"><BookOpenCheck className="h-4 w-4" /></div>
          <div>
            <div className="text-[13px] font-semibold leading-none">LogPulse AI</div>
            <div className="text-[10px] text-mute">Predictive incident intelligence</div>
          </div>
        </div>
        <nav className="flex flex-col gap-0.5 p-2">
          {NAV.map(({ href, label, Icon }) => {
            const active = href === "/" ? pathname === "/" : pathname.startsWith(href);
            return (
              <Link key={href} href={href} aria-current={active ? "page" : undefined} className={cx("flex items-center gap-2 rounded px-2 py-1.5 text-[13px]", active ? "bg-accent/15 font-medium text-accent" : "text-mute hover:bg-panel2 hover:text-ink")}>
                <Icon className="h-4 w-4" aria-hidden /> {label}
              </Link>
            );
          })}
        </nav>
        <div className="absolute inset-x-0 bottom-0 border-t border-line p-3 text-[10px] leading-snug text-mute">
          RBAC & multi-tenant active. Advisory only — no remediation is executed automatically.
        </div>
      </aside>
      {open && <div className="fixed inset-0 z-30 bg-black/50 lg:hidden" onClick={() => setOpenPath(null)} />}
      <div className="flex min-w-0 flex-1 flex-col">
        <Header onMenu={() => setOpenPath(pathname)} />
        <main className="min-w-0 flex-1 p-4">
          {error && !analysis && (
            <div className="mb-3 rounded border border-red-500/40 bg-red-500/10 p-3 text-red-200" role="alert">{error}</div>
          )}
          {error && analysis && <div className="mb-3 rounded border border-red-500/40 bg-red-500/10 p-2 text-[12px] text-red-200" role="alert">{error}</div>}
          {!analysis && loading ? <Spinner label="Loading dataset and running the five-agent analysis…" /> : children}
        </main>
      </div>
      <EvidenceModal />
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  return (
    <AppProvider>
      <Frame>{children}</Frame>
    </AppProvider>
  );
}
