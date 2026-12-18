"use client";
import { Drawer } from "./Drawer";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, useRef, Fragment, type ReactNode } from "react";
import {
  Activity,
  Bell,
  Eye,
  EyeOff,
  PanelLeft,
  ChevronDown,
  Bot,
  Cpu,
  Database,
  FlaskConical,
  Gauge,
  GitBranch,
  KeyRound,
  LogOut,
  Menu,
  Moon,
  Network,
  PlayCircle,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  Siren,
  Sun,
  TrendingUp,
} from "lucide-react";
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

function Brand() {
  return (
    <div className="brand">
      <span className="mark" aria-hidden />
      <strong>
        LogPulse <span className="text-accent">AI</span>
      </strong>
    </div>
  );
}

function LoginScreen() {
  const { login, demoLogin, demoAuthEnabled, oidcEnabled } = useApp();
  const [email, setEmail] = useState("");
  const [show, setShow] = useState(false);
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
    <main className="login">
      <section className="identity">
        <Brand />
        <div>
          <h2>
            See incidents
            <br />
            before they happen.
          </h2>
          <p>Predictive intelligence for resilient infrastructure.</p>
        </div>
        <svg aria-hidden viewBox="0 0 640 220">
          {Array.from({ length: 26 }, (_, i) => (
            <path
              key={i}
              d={`M0 ${96 + i * 3} Q 90 ${60 + i * 6} 172 117 T265 ${88 + i * 3} L314 ${12 + i * 5} L365 ${203 - i * 3} L408 ${69 + i * 2} Q470 ${160 - i * 4} 640 ${65 + i * 4}`}
              stroke="currentColor"
              fill="none"
              opacity={0.85 - i * 0.027}
            />
          ))}
        </svg>
      </section>
      <div className="login-body">
        <div className="w-full max-w-sm space-y-6">
          <div className="lg:hidden">
            <Brand />
          </div>
          <div>
            <h1 className="text-3xl font-semibold tracking-tight">Sign in</h1>
            <p className="mt-2 text-mute">Use your organization account to access LogPulse.</p>
          </div>
          <form className="space-y-5" onSubmit={submit}>
            {err && (
              <div className="rounded border border-red-500/40 bg-red-500/10 p-2 text-sm text-red-200" role="alert">
                {err}
              </div>
            )}
            <label className="block text-sm">
              <span className="text-mute">Email</span>
              <input
                className={cx(inputCls, "mt-0.5 w-full")}
                type="email"
                placeholder="you@company.com"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                aria-label="Email"
              />
            </label>
            <div className="block text-sm">
              <label htmlFor="lp-password" className="text-mute">
                Password
              </label>
              <span className="relative block">
                <input
                  className={cx(inputCls, "mt-0.5 w-full pr-12")}
                  type={show ? "text" : "password"}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  aria-label="Password"
                  placeholder="Enter password"
                  id="lp-password"
                />
                <button
                  className="absolute right-1 top-1/2 grid size-9 -translate-y-1/2 place-items-center rounded-md"
                  type="button"
                  onClick={() => setShow(!show)}
                  aria-label={show ? "Hide password" : "Show password"}
                >
                  {show ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Btn className="w-full" type="submit" variant="primary" disabled={busy}>
                <KeyRound className="h-3.5 w-3.5" /> {busy ? "Signing in…" : "Sign in"}
              </Btn>
            </div>
          </form>
          {oidcEnabled && (
            <form action="/api/v1/auth/oidc/start" method="get">
              <Btn type="submit" className="w-full" disabled={busy}>
                <ShieldCheck size={16} /> Sign in with SSO (OIDC)
              </Btn>
            </form>
          )}
          {demoAuthEnabled && (
            <details className="rounded-xl border border-line bg-panel">
              <summary className="flex min-h-11 items-center justify-between px-4 font-semibold">
                Explore demo workspace <ChevronDown size={16} aria-hidden />
              </summary>
              <div className="divide-y divide-line border-t border-line px-3">
                {([
                  ["admin", "Admin", "Settings, access and governance"],
                  ["sre", "SRE", "Investigation, approvals and simulations"],
                  ["analyst", "Analyst", "Datasets, evaluation and notes"],
                  ["viewer", "Viewer", "Read-only workspace and exports"],
                  ["sandbox", "Sandbox admin", "Separate demo organization"],
                ] as const).map(([role, label, description]) => (
                  <button key={role} type="button" disabled={busy} onClick={() => quick(role)}
                    className="flex min-h-11 w-full flex-wrap items-baseline justify-between gap-x-3 rounded px-2 py-2 text-left hover:bg-panel2">
                    <span className="font-medium text-ink">{label}</span>
                    <span className="text-xs text-mute">{description}</span>
                  </button>
                ))}
              </div>
            </details>
          )}
        </div>
      </div>
    </main>
  );
}

function Header({ onMenu, collapse }: { onMenu: () => void; collapse: () => void }) {
  const {
    datasets,
    datasetId,
    setDatasetId,
    analysis,
    loading,
    error,
    theme,
    toggleTheme,
    replayActive,
    setAsOf,
    user,
    org,
    logout,
  } = useApp();
  const router = useRouter();
  const [q, setQ] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const toolbar = useRef<HTMLElement>(null);
  const datasetPicker = useRef<HTMLDetailsElement>(null);
  const datasetSearch = useRef<HTMLInputElement>(null);
  const [datasetQuery, setDatasetQuery] = useState("");
  const matchingDatasets = datasets.filter((d) => d.name.toLowerCase().includes(datasetQuery.trim().toLowerCase()));
  useEffect(() => {
    function dismiss(e: MouseEvent | KeyboardEvent) {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      toolbar.current?.querySelectorAll("details[open]").forEach((el) => {
        if (e instanceof KeyboardEvent || !el.contains(e.target as Node)) {
          el.removeAttribute("open");
          if (e instanceof KeyboardEvent && el.contains(document.activeElement)) el.querySelector("summary")?.focus();
        }
      });
    }
    document.addEventListener("click", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("click", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, []);
  const ds = datasets.find((d) => d.id === datasetId);
  const alerts = analysis?.incidents.filter((i) => i.riskScore >= 25 && i.active).length ?? 0;
  const mode = ds?.synthetic ? "Synthetic" : ds?.kind === "upload" ? "Upload" : ds ? "LogHub" : "Loading";
  const choices = [
    ...NAV.map((n) => ({ label: n.label, go: () => router.push(n.href) })),
    ...(analysis?.incidents ?? []).map((i) => ({
      label: i.id + " · " + i.title,
      go: () => router.push("/incidents/" + i.id),
    })),
    ...(analysis?.services ?? []).map((s) => ({
      label: "Service · " + s.label,
      go: () => router.push("/predictive?service=" + encodeURIComponent(s.service)),
    })),
    ...datasets.map((d) => ({ label: "Dataset · " + d.name, go: () => setDatasetId(d.id) })),
  ]
    .filter((c) => c.label.toLowerCase().includes(q.trim().toLowerCase()))
    .slice(0, 20);
  if (q.trim())
    choices.push({ label: "Search logs for “" + q + "”", go: () => router.push("/logs?q=" + encodeURIComponent(q)) });
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (!document.querySelector(".drawer[open]") && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        dialog.current?.showModal();
      }
    }
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);
  return (
    <header ref={toolbar} className="toolbar">
      <button className="lg:hidden" aria-label="Open navigation" onClick={onMenu}>
        <Menu size={20} />
      </button>
      <button className="hidden lg:block" title="Toggle sidebar" aria-label="Toggle sidebar" onClick={collapse}>
        <PanelLeft size={18} />
      </button>
      <details className="dataset-picker" ref={datasetPicker} onToggle={(e) => {
        if (e.currentTarget.open) {
          setDatasetQuery("");
          requestAnimationFrame(() => datasetSearch.current?.focus());
        }
      }}>
        <summary aria-label={ds?.name ? `Dataset selector: ${ds.name}` : "Dataset selector"} title={ds?.name}>
          <Database size={16} aria-hidden />
          <span className="truncate">{ds?.name ?? "Select dataset"}</span>
          <ChevronDown size={14} aria-hidden />
        </summary>
        <div className="popover" aria-label="Available datasets">
          <label htmlFor="lp-dataset-search" className="sr-only">Search datasets</label>
          <input ref={datasetSearch} id="lp-dataset-search" placeholder="Search datasets"
            className={cx(inputCls, "w-full")} value={datasetQuery} onChange={(e) => setDatasetQuery(e.target.value)} />
          <ul className="mt-2 max-h-56 divide-y divide-line overflow-y-auto">
            {matchingDatasets.map((d) => (
              <li key={d.id}>
                <button type="button" aria-pressed={d.id === datasetId}
                  className="flex min-h-11 w-full items-center justify-between gap-2 rounded px-2 py-2 text-left hover:bg-panel2"
                  onClick={() => {
                    setDatasetId(d.id);
                    if (datasetPicker.current) datasetPicker.current.open = false;
                    datasetPicker.current?.querySelector("summary")?.focus();
                  }}>
                  <span className={cx("min-w-0 font-medium", d.id === datasetId && "text-accent")}>{d.name}</span>
                  <span className="shrink-0 text-xs text-mute">{d.synthetic ? "Synthetic" : d.kind === "upload" ? "Upload" : "LogHub"}</span>
                </button>
              </li>
            ))}
          </ul>
          {!matchingDatasets.length && <p role="status">No datasets match your search.</p>}
        </div>
      </details>
      <details className="source">
        <summary>
          {replayActive ? "Replay" : "Historical"} · {mode} <ChevronDown size={14} />
        </summary>
        <div className="popover">
          <b>{ds?.name}</b>
          {analysis && (
            <>
              <p>
                {fmtDT(analysis.asOfMs)} · {fmtTime(analysis.rangeStart)}–{fmtTime(analysis.rangeEnd)}
              </p>
              <p>
                Run {analysis.run.runId} · {analysis.run.algorithmVersion} · config {analysis.run.configVersion}
              </p>
              {analysis.run.limitations.map((v, i) => (
                <p key={i}>{v}</p>
              ))}
              {analysis.asOfMs < analysis.rangeEnd && <Btn onClick={() => setAsOf("end")}>Jump to end</Btn>}
            </>
          )}
        </div>
      </details>
      <span role="status" className="text-xs text-mute">
        {loading ? (
          <Activity className="pulse-dot" size={18} />
        ) : error ? (
          "Analysis error"
        ) : analysis?.run.status === "partial" ? (
          "Partial results"
        ) : (
          analysis && <span className="hidden xl:inline">{fmtDT(analysis.asOfMs)}</span>
        )}
      </span>
      <button className="search-launch ml-auto" aria-label="Search workspace" onClick={() => dialog.current?.showModal()}>
        <Search size={17} />
        <span className="hidden xl:inline">Search workspace <kbd aria-hidden="true" className="ml-1 text-xs">⌘ K</kbd></span>
      </button>
      <dialog
        ref={dialog}
        aria-label="Search workspace"
        onClose={() => setQ("")}
        onKeyDown={(e) => {
          const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("input,button"));
          const i = items.indexOf(document.activeElement as HTMLElement);
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
          }
          if (e.key === "Enter" && i === 0) {
            e.preventDefault();
            items[1]?.click();
          }
        }}
      >
        <input
          autoFocus
          className={inputCls + " w-full"}
          placeholder="Find pages, incidents, services, datasets or logs"
          aria-label="Search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        {choices.map((c, i) => (
          <button
            key={i}
            className="block w-full rounded-lg p-3 text-left hover:bg-panel2"
            onClick={() => {
              dialog.current?.close();
              c.go();
            }}
          >
            {c.label}
          </button>
        ))}
        <Btn onClick={() => dialog.current?.close()}>Close</Btn>
      </dialog>
      <Link href="/incidents" className="flex items-center gap-1" aria-label="Open elevated incidents" title={alerts ? alerts + " elevated incidents" : "Open Incident Center"}>
        <Bell size={18} />
      </Link>
      <button onClick={toggleTheme} aria-label="Toggle light/dark theme">
        {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
      </button>
      <details>
        <summary className="avatar" aria-label="Account">
          {user?.email[0].toUpperCase()}
        </summary>
        <div className="popover">
          <b>{user?.email}</b>
          <p>
            {org?.name} · {user?.role}
          </p>
          <Btn onClick={() => logout()}>
            <LogOut size={16} /> Sign out
          </Btn>
        </div>
      </details>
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
      .then((d) => {
        if (active) {
          setData({ id: evidenceId, ...d });
          setErr(null);
        }
      })
      .catch((e) => {
        if (active) {
          setErr({ id: evidenceId, message: e.message });
          setData(null);
        }
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [evidenceId]);
  const activeData = data?.id === evidenceId ? data : null;
  const activeErr = err?.id === evidenceId ? err.message : null;
  if (!evidenceId) return null;
  return (
    <Drawer title="Evidence details" onDismiss={() => openEvidence(null)}>
      <div className="mb-3 flex items-start justify-between gap-2">
        <div>
          <div className="text-xs uppercase tracking-wide text-mute">
            Evidence · {activeData?.evidence.kind.replace(/_/g, " ")}
          </div>
          <h2 className="text-base font-semibold">{activeData?.evidence.title ?? evidenceId}</h2>
        </div>
      </div>
      {activeErr && <p className="text-red-300">{activeErr}</p>}
      {!activeData && !activeErr && <Spinner />}
      {activeData && (
        <div className="space-y-3">
          <p className="text-[13px]">{activeData.evidence.summary}</p>
          {activeData.evidence.series && activeData.evidence.series.length > 1 && (
            <MetricChart series={activeData.evidence.series} height={170} label={activeData.evidence.metric ?? "metric"} />
          )}
          <div>
            <div className="mb-1 text-xs uppercase tracking-wide text-mute">
              Raw supporting log events ({activeData.events.length}) — secrets redacted, rendered as plain text
            </div>
            {activeData.events.length === 0 && (
              <p className="text-sm text-mute">No raw events attached (metric-window or forecast evidence).</p>
            )}
            <ul className="space-y-1">
              {activeData.events.map((e) => (
                <li key={e.event_id} className="rounded border border-line bg-panel2 p-2 font-mono text-xs">
                  <div className="flex flex-wrap items-center gap-2 text-mute">
                    <span>{e.event_id}</span>
                    <span>{fmtDT(e.timestamp)}</span>
                    <span className="text-ink">{e.service_name}</span>
                    <SeverityBadge
                      sev={
                        e.severity === "warn"
                          ? "medium"
                          : e.severity === "fatal"
                            ? "critical"
                            : e.severity === "error"
                              ? "high"
                              : "info"
                      }
                    />
                    {e.trace_id && <span>trace {e.trace_id.slice(0, 8)}</span>}
                  </div>
                  <div className="mt-1 whitespace-pre-wrap break-words">{e.message}</div>
                </li>
              ))}
            </ul>
          </div>
          <div className="flex gap-2">
            <Btn
              onClick={() => {
                openEvidence(null);
                router.push(
                  `/advisor?q=${encodeURIComponent(`Show evidence supporting this prediction (${activeData.evidence.title})`)}`,
                );
              }}
            >
              <Bot className="h-3.5 w-3.5" /> Ask advisor
            </Btn>
            {activeData.events[0] && (
              <Btn
                onClick={() => {
                  openEvidence(null);
                  router.push(`/logs?q=${encodeURIComponent(`service:${activeData.events[0].service_name}`)}`);
                }}
              >
                <ScrollText className="h-3.5 w-3.5" /> Open in Log Explorer
              </Btn>
            )}
          </div>
        </div>
      )}
    </Drawer>
  );
}

function Frame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { user, authChecked, error, analysis, loading, refresh, datasetId } = useApp();
  const [openPath, setOpenPath] = useState<string | null>(null);
  const open = openPath === pathname;
  const rail = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    const trigger = document.activeElement as HTMLElement | null;
    rail.current?.querySelector("a")?.focus();
    const desktop = matchMedia("(min-width:1024px)");
    function reset() {
      if (desktop.matches) setOpenPath(null);
    }
    desktop.addEventListener("change", reset);
    return () => {
      desktop.removeEventListener("change", reset);
      trigger?.focus();
    };
  }, [open]);
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setCompact(localStorage.getItem("lp-nav") === "compact"));
    return () => cancelAnimationFrame(id);
  }, []);
  useEffect(() => {
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape") setOpenPath(null);
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, []);

  if (!authChecked) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-app">
        <Spinner label="Checking authenticated session…" />
      </div>
    );
  }
  if (!user) return <LoginScreen />;

  return (
    <div className={cx("flex min-h-screen", compact && "compact")}>
      <a className="sr-only focus:not-sr-only" href="#workspace">
        Skip navigation
      </a>
      <aside ref={rail} className={cx("rail", open && "visible-nav")} aria-label="Primary navigation">
        <Brand />
        <nav>
          {NAV.map(({ href, label, Icon }, i) => {
            const group = (
              { 0: "Operations", 3: "Investigation", 7: "Intelligence", 10: "Administration" } as Record<number, string>
            )[i];
            return (
              <Fragment key={href}>
                {group && <h2>{group}</h2>}
                <Link
                  href={href}
                  aria-label={label}
                  title={label}
                  onClick={() => setOpenPath(null)}
                  aria-current={pathname === href || (href !== "/" && pathname.startsWith(href + "/")) ? "page" : undefined}
                >
                  <Icon size={18} />
                  <span>{label}</span>
                </Link>
              </Fragment>
            );
          })}
        </nav>
        <p className="rail-notice mt-auto px-3 pt-4 pb-2 text-xs text-mute">Advisory only · Actions require review</p>
      </aside>
      {open && (
        <button
          className="fixed inset-0 z-30 bg-black/50 lg:hidden"
          onClick={() => setOpenPath(null)}
          aria-label="Close navigation"
        />
      )}
      <div inert={open} className="min-w-0 flex-1">
        <Header
          onMenu={() => setOpenPath(pathname)}
          collapse={() => {
            setCompact(!compact);
            localStorage.setItem("lp-nav", compact ? "expanded" : "compact");
          }}
        />
        <main id="workspace">
          {error && !analysis && (
            <div className="mb-3 rounded border border-red-500/40 bg-red-500/10 p-3 text-red-200" role="alert">
              {error} <Btn onClick={refresh}>Retry</Btn>
            </div>
          )}
          {error && analysis && (
            <div className="mb-3 rounded border border-red-500/40 bg-red-500/10 p-2 text-sm text-red-200" role="alert">
              {error} <Btn onClick={refresh}>Retry</Btn>
            </div>
          )}
          {!analysis && loading && pathname !== "/data" && pathname !== "/settings" ? (
            <Spinner label="Loading dataset and running the five-agent analysis…" />
          ) : (
            <Fragment key={pathname === "/data" || pathname === "/settings" ? pathname : datasetId}>{children}</Fragment>
          )}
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
