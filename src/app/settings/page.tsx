"use client";
import { Sections } from "@/components/ui";
import { useEffect, useId, useState } from "react";
import { Save, RotateCcw, Trash2 } from "lucide-react";
import { useApp } from "@/components/AppProvider";
import { Btn, Card, Disclosure, PageHeader, Spinner, api, inputCls } from "@/components/ui";
import { validateConfig } from "@/lib/engine/config";
import type { AnalysisConfig } from "@/lib/engine/types";
import type { AuditLogRow, UserRecord, UserRole } from "@/db/store";

type Audit = { id: number; changedAt: string; changes: unknown };
type SafeUser = Omit<UserRecord, "passwordHash">;
type FeedbackState = {
  items: { id: number; datasetId: string; targetId: string; label: string; createdAt: string }[];
  insights: { counts: Record<string, number>; total: number; suggestions: string[] };
};

const Num = ({
  label,
  hint,
  value,
  onChange,
  step = 1,
  range,
}: {
  label: string;
  hint: string;
  value: number;
  onChange: (n: number) => void;
  step?: number;
  range?: readonly [number, number];
}) => {
  const hintId = useId();
  const invalid = !!range && (!Number.isFinite(value) || value < range[0] || value > range[1]);
  return (
    <label className="block text-sm">
      <span className="font-medium">{label}</span>
      <input
        type="number"
        step={step}
        min={range?.[0]}
        max={range?.[1]}
        aria-describedby={hintId}
        aria-invalid={invalid || undefined}
        className={`${inputCls} mt-0.5 w-full`}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span id={hintId} className="block text-xs text-mute">{hint}
        {range && <span className={invalid ? "block text-red-300" : "block"}>Allowed: {range[0]}–{range[1]}.</span>}
      </span>
    </label>
  );
};

export default function Settings() {
  const { refresh, theme, toggleTheme, role, org, reloadDatasets } = useApp();
  const [saved, setSaved] = useState<AnalysisConfig | null>(null);
  const [cfg, setCfg] = useState<AnalysisConfig | null>(null);
  const [audit, setAudit] = useState<Audit[]>([]);
  const [secAudit, setSecAudit] = useState<AuditLogRow[]>([]);
  const [users, setUsers] = useState<SafeUser[]>([]);
  const [fb, setFb] = useState<FeedbackState | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [newDep, setNewDep] = useState({ from: "", to: "" });
  const isAdmin = role === "admin";

  const load = async () => {
    const r = await api<{ config: AnalysisConfig; audit: Audit[] }>("/api/v1/settings");
    setCfg(r.config);
    setSaved(r.config);
    setAudit(r.audit);
    api<FeedbackState>("/api/v1/feedback")
      .then(setFb)
      .catch(() => {});
    if (isAdmin) {
      api<{ items: SafeUser[] }>("/api/v1/auth/users")
        .then((u) => setUsers(u.items))
        .catch(() => {});
      api<{ items: AuditLogRow[] }>("/api/v1/audit")
        .then((a) => setSecAudit(a.items))
        .catch(() => {});
    }
  };
  useEffect(() => {
    let active = true;
    api<{ config: AnalysisConfig; audit: Audit[] }>("/api/v1/settings")
      .then((r) => {
        if (active) {
          setCfg(r.config);
          setSaved(r.config);
          setAudit(r.audit);
        }
      })
      .catch((e) => {
        if (active) setMsg({ ok: false, text: e.message });
      });
    api<FeedbackState>("/api/v1/feedback")
      .then((f) => {
        if (active) setFb(f);
      })
      .catch(() => {});
    if (isAdmin) {
      api<{ items: SafeUser[] }>("/api/v1/auth/users")
        .then((u) => {
          if (active) setUsers(u.items);
        })
        .catch(() => {});
      api<{ items: AuditLogRow[] }>("/api/v1/audit")
        .then((a) => {
          if (active) setSecAudit(a.items);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [isAdmin]);

  const dirty = JSON.stringify(saved) !== JSON.stringify(cfg);
  useEffect(() => {
    if (!dirty) return;
    function leave(e: MouseEvent) {
      const link = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (link && !link.target && !e.ctrlKey && !e.metaKey && !confirm("Discard unsaved configuration changes?")) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
    document.addEventListener("click", leave, true);
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", leave, true);
    };
  }, [dirty]);
  if (!cfg) return msg ? <p role="alert">{msg.text}</p> : <Spinner />;
  const up = <K extends keyof AnalysisConfig>(k: K, v: AnalysisConfig[K]) => setCfg({ ...cfg, [k]: v });
  const errors = validateConfig(cfg).errors;
  const save = async () => {
    if (errors.length) return;
    try {
      const { version: _v, ...patch } = cfg;
      void _v;
      const r = await api<{ config: AnalysisConfig }>("/api/v1/settings", { method: "PATCH", body: JSON.stringify(patch) });
      setCfg(r.config);
      setSaved(r.config);
      setMsg({ ok: true, text: "Saved for organization. Analysis, risk scores and evaluation are recomputed." });
      await load();
      refresh();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };
  const reset = async () => {
    try {
      const r = await api<{ config: AnalysisConfig }>("/api/v1/settings/reset", { method: "POST" });
      setCfg(r.config);
      setSaved(r.config);
      setMsg({ ok: true, text: "Defaults restored." });
      await load();
      refresh();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };
  const purge = async () => {
    try {
      const r = await api<{ deletedIds: string[] }>("/api/v1/retention/purge", { method: "POST" });
      setMsg({ ok: true, text: `Retention purge completed: ${r.deletedIds.length} expired dataset(s) removed.` });
      await reloadDatasets();
      await load();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };
  const changeUserRole = async (userId: string, nextRole: UserRole) => {
    try {
      await api(`/api/v1/auth/users/${userId}`, { method: "PATCH", body: JSON.stringify({ role: nextRole }) });
      setMsg({ ok: true, text: `Updated user role to ${nextRole}.` });
      await load();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };
  const w = cfg.riskWeights;
  const wsum = Object.values(w).reduce((a, b) => a + b, 0);
  return (
    <div className="space-y-4">
      <PageHeader
        title="Settings & Security Governance"
        subtitle={`Organization: ${org?.name ?? "Default"} · Your role: ${role}. `}
      >
        {dirty && (
          <>
            <span className="text-amber-300" role="status">
              Unsaved changes
            </span>
            <Btn onClick={() => setCfg(saved)}>Discard</Btn>
          </>
        )}
        <Btn variant="primary" disabled={!isAdmin || !dirty || errors.length > 0} onClick={save}>
          <Save className="h-3.5 w-3.5" /> Save & re-analyse
        </Btn>
        <Btn
          disabled={!isAdmin}
          onClick={() => {
            if (confirm("Replace all organization settings with defaults?")) void reset();
          }}
        >
          <RotateCcw className="h-3.5 w-3.5" /> Reset to defaults
        </Btn>
      </PageHeader>
      {dirty && errors.length > 0 && (
        <div role="alert" className="rounded border border-line bg-panel p-3 text-red-300">
          <p className="font-medium">Fix these settings before saving</p>
          <ul className="list-disc pl-5">{errors.map((error) => <li key={error}>{error}</li>)}</ul>
        </div>
      )}
      {!isAdmin && (
        <Disclosure tone="warn">
          Only users with the <b>admin</b> role can modify organization settings, manage RBAC users, view security audit
          logs, or run retention purges.
        </Disclosure>
      )}
      {msg && (
        <div
          className={`rounded border p-2 text-sm ${msg.ok ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200" : "border-red-500/40 bg-red-500/10 text-red-200"}`}
          role="status"
        >
          {msg.text}
        </div>
      )}
      <Sections labels={["Detection", "Forecasting", "Services & SLOs", "Privacy & theme", "Feedback", "Access & audit"]}>
        <>
          {" "}
          <Card title="Anomaly detection" subtitle="These settings are applied to analysis only after you save.">
            <div className="grid max-w-4xl gap-x-8 gap-y-5 sm:grid-cols-2">
              <Num
                label="Sensitivity (1–10)"
                hint="Higher = lower z-threshold and smaller minimum effect sizes (more alerts)."
                range={[1, 10]}
                value={cfg.sensitivity}
                onChange={(n) => up("sensitivity", n)}
              />
              <Num
                label="Analysis window (minutes)"
                hint="Tumbling window length used for features (1–60)."
                range={[1, 60]}
                value={cfg.windowMinutes}
                onChange={(n) => up("windowMinutes", n)}
              />
              <Num
                label="Baseline window (minutes)"
                hint="Leading period used to fit baselines (assumed normal)."
                range={[20, 600]}
                value={cfg.baselineMinutes}
                onChange={(n) => up("baselineMinutes", n)}
              />
              <Num
                label="Min samples per window"
                hint="Minimum log events for log-derived ratios."
                range={[1, 500]}
                value={cfg.minSamplesPerWindow}
                onChange={(n) => up("minSamplesPerWindow", n)}
              />
              <Num
                label="Min baseline windows"
                hint="Metrics with fewer baseline windows are skipped."
                range={[3, 100]}
                value={cfg.minBaselineWindows}
                onChange={(n) => up("minBaselineWindows", n)}
              />
              <Num
                label="Persistence (windows)"
                hint="Consecutive abnormal windows required to confirm an anomaly."
                range={[1, 6]}
                value={cfg.persistenceWindows}
                onChange={(n) => up("persistenceWindows", n)}
              />
              <Num
                label="Correlation gap (minutes)"
                hint="Max time gap for grouping anomalies into one incident."
                range={[1, 120]}
                value={cfg.correlationGapMinutes}
                onChange={(n) => up("correlationGapMinutes", n)}
              />
            </div>
          </Card>
        </>
        <>
          {" "}
          <Card title="Forecasting & risk scoring">
            <div className="grid gap-3 md:grid-cols-4">
              <label className="block text-sm">
                <span className="font-medium">Forecast horizon</span>
                <select
                  className={`${inputCls} mt-0.5 w-full`}
                  value={cfg.forecastHorizonMinutes}
                  onChange={(e) => up("forecastHorizonMinutes", +e.target.value)}
                >
                  {[5, 15, 30, 60].map((h) => (
                    <option key={h} value={h}>
                      {h} minutes
                    </option>
                  ))}
                </select>
              </label>
              <Num
                label="Forecast windows (min samples)"
                hint="Contiguous windows needed for a trend."
                range={[4, 30]}
                value={cfg.forecastWindows}
                onChange={(n) => up("forecastWindows", n)}
              />
              <Num
                label="Actionable-warning risk threshold"
                hint="Incident risk at/above which a warning is raised."
                range={[10, 95]}
                value={cfg.warningRiskThreshold}
                onChange={(n) => up("warningRiskThreshold", n)}
              />
              <div />
              {(["moderate", "high", "critical"] as const).map((k) => (
                <Num
                  key={k}
                  label={`Risk class: ${k} ≥`}
                  hint="Score thresholds (low < moderate < high < critical)."
                  value={cfg.riskThresholds[k]}
                  onChange={(n) => up("riskThresholds", { ...cfg.riskThresholds, [k]: n })}
                />
              ))}
            </div>
            <div className="mt-3 grid gap-3 md:grid-cols-3">
              {(Object.keys(w) as (keyof typeof w)[]).map((k) => (
                <Num
                  key={k}
                  label={`Weight: ${k}`}
                  hint={`${((w[k] / wsum) * 100).toFixed(1)}% after normalisation (illustrative starting value, not validated).`}
                  value={w[k]}
                  onChange={(n) => up("riskWeights", { ...w, [k]: n })}
                />
              ))}
            </div>
          </Card>
        </>
        <>
          {" "}
          <Card
            title="Service criticality, SLOs & dependencies"
            subtitle="Tier 0 = shared infrastructure · 1 = revenue-critical · 2 = supporting · 3 = background"
          >
            <div className="overflow-x-auto">
              <table className="w-full min-w-[700px] text-left text-sm">
                <thead className="text-xs uppercase text-mute">
                  <tr>
                    <th className="py-1">Service</th>
                    <th>Tier</th>
                    <th>Latency SLO (ms)</th>
                    <th>Error-rate SLO</th>
                    <th>Availability target %</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(cfg.services).map(([id, s]) => (
                    <tr key={id} className="border-t border-line">
                      <td className="py-1 font-medium">{id}</td>
                      <td>
                        <select
                          className={inputCls}
                          aria-label={id + " tier"}
                          value={s.tier}
                          onChange={(e) =>
                            up("services", { ...cfg.services, [id]: { ...s, tier: +e.target.value as 0 | 1 | 2 | 3 } })
                          }
                        >
                          {[0, 1, 2, 3].map((t) => (
                            <option key={t}>{t}</option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <input
                          type="number"
                          className={`${inputCls} w-24`}
                          aria-label={id + " latency in milliseconds"}
                          value={s.sloLatencyMs}
                          onChange={(e) =>
                            up("services", { ...cfg.services, [id]: { ...s, sloLatencyMs: +e.target.value } })
                          }
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          step="0.001"
                          className={`${inputCls} w-24`}
                          aria-label={id + " error rate"}
                          value={s.sloErrorRate}
                          onChange={(e) =>
                            up("services", { ...cfg.services, [id]: { ...s, sloErrorRate: +e.target.value } })
                          }
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          step="0.01"
                          className={`${inputCls} w-24`}
                          aria-label={id + " availability"}
                          value={s.sloAvailability}
                          onChange={(e) =>
                            up("services", { ...cfg.services, [id]: { ...s, sloAvailability: +e.target.value } })
                          }
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-3">
              <div className="mb-1 text-xs uppercase tracking-wide text-mute">
                Configured dependencies (from depends on → to)
              </div>
              <div className="flex flex-wrap gap-1.5">
                {cfg.dependencies.map((d, i) => (
                  <span
                    key={i}
                    className="flex items-center gap-1 rounded border border-line bg-panel2 px-1.5 py-0.5 text-xs"
                  >
                    {d.from} → {d.to}
                    <button
                      aria-label={`Remove dependency ${d.from} to ${d.to}`}
                      className="text-red-300"
                      onClick={() =>
                        up(
                          "dependencies",
                          cfg.dependencies.filter((_, k) => k !== i),
                        )
                      }
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <div className="mt-2 flex gap-2">
                <select
                  className={inputCls}
                  aria-label="Dependency source"
                  value={newDep.from}
                  onChange={(e) => setNewDep({ ...newDep, from: e.target.value })}
                >
                  <option value="">from…</option>
                  {Object.keys(cfg.services).map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
                <select
                  className={inputCls}
                  aria-label="Dependency target"
                  value={newDep.to}
                  onChange={(e) => setNewDep({ ...newDep, to: e.target.value })}
                >
                  <option value="">to…</option>
                  {Object.keys(cfg.services).map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
                <Btn
                  disabled={!newDep.from || !newDep.to || newDep.from === newDep.to}
                  onClick={() => {
                    up("dependencies", [...cfg.dependencies, newDep]);
                    setNewDep({ from: "", to: "" });
                  }}
                >
                  Add dependency
                </Btn>
              </div>
            </div>
          </Card>
        </>
        <>
          {" "}
          <Card title="Redaction, retention & appearance">
            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-2 text-sm">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={cfg.redaction.emails}
                    onChange={(e) => up("redaction", { ...cfg.redaction, emails: e.target.checked })}
                  />{" "}
                  Redact email addresses
                </label>
                <label className="block">
                  <span className="font-medium">Custom redaction regex (one per line, max 20)</span>
                  <textarea
                    className={`${inputCls} mt-0.5 h-20 w-full font-mono`}
                    value={cfg.redaction.customPatterns.join("\n")}
                    onChange={(e) =>
                      up("redaction", { ...cfg.redaction, customPatterns: e.target.value.split("\n").filter(Boolean) })
                    }
                  />
                </label>
                <Disclosure>
                  Built-in rules redact bearer tokens, Authorization headers, JWTs, passwords/API keys, connection strings,
                  AWS/GitHub/AI/Slack keys, private keys and card/SSN numbers at ingestion.
                </Disclosure>
              </div>
              <div className="space-y-2 text-sm">
                <Num
                  label="Data retention (days)"
                  hint="Uploaded datasets expire after this many days."
                  range={[1, 365]}
                value={cfg.retentionDays}
                  onChange={(n) => up("retentionDays", n)}
                />
                <div className="flex flex-wrap gap-2">
                  <Btn onClick={toggleTheme}>Switch to {theme === "dark" ? "light" : "dark"} mode</Btn>
                  {isAdmin && (
                    <Btn
                      variant="danger"
                      onClick={() => {
                        if (confirm("Permanently purge expired datasets?")) void purge();
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" /> Purge expired datasets now
                    </Btn>
                  )}
                </div>
              </div>
            </div>
          </Card>
        </>
        <>
          {" "}
          {!fb && <p>No feedback available.</p>}
          {fb && (
            <Card
              title="Operator feedback & advisory tuning insights"
              subtitle={`${fb.items.length} feedback record(s) collected; thresholds never change silently`}
            >
              <ul className="list-disc pl-5 text-sm text-mute">
                {fb.insights.suggestions.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
              {fb.items.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2 text-xs">
                  {Object.entries(fb.insights.counts).map(([k, v]) => (
                    <span key={k} className="rounded border border-line px-2 py-0.5">
                      {k.replace(/_/g, " ")}: <b>{v}</b>
                    </span>
                  ))}
                </div>
              )}
            </Card>
          )}
        </>
        <>
          {" "}
          {isAdmin && (
            <div className="grid gap-4 lg:grid-cols-2">
              <Card title="Organization RBAC users" subtitle={`Tenant: ${org?.name ?? "default"}`}>
                <table className="w-full text-left text-sm">
                  <thead className="text-xs uppercase text-mute">
                    <tr>
                      <th className="py-1">User</th>
                      <th>Email</th>
                      <th>Role</th>
                    </tr>
                  </thead>
                  <tbody>
                    {users.map((u) => (
                      <tr key={u.id} className="border-t border-line">
                        <td className="py-1 font-medium">{u.name}</td>
                        <td className="text-mute">{u.email}</td>
                        <td>
                          <select
                            className={inputCls}
                            value={u.role}
                            onChange={(e) => changeUserRole(u.id, e.target.value as UserRole)}
                            aria-label={`Role for ${u.email}`}
                          >
                            {(["admin", "sre", "analyst", "viewer"] as const).map((r) => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
              <Card title="Security audit log" subtitle="Latest 100 organization-scoped events">
                <ul className="max-h-56 space-y-1 overflow-y-auto font-mono text-xs">
                  {secAudit.map((a) => (
                    <li key={a.id} className="border-b border-line/50 pb-0.5">
                      <span className="text-mute">{a.createdAt.slice(0, 19).replace("T", " ")}</span> <b>{a.action}</b> (
                      {a.status}) · {a.actorEmail ?? "anon"} · {a.resourceType}
                      {a.resourceId ? `:${a.resourceId}` : ""}
                    </li>
                  ))}
                  {!secAudit.length && <li className="text-mute">No audit records yet.</li>}
                </ul>
              </Card>
            </div>
          )}
          <Card title="Configuration audit log">
            <ul className="max-h-48 space-y-1 overflow-y-auto font-mono text-xs">
              {audit.map((a) => (
                <li key={a.id}>
                  <span className="text-mute">{a.changedAt.slice(0, 19).replace("T", " ")}</span>{" "}
                  {JSON.stringify(a.changes).slice(0, 220)}
                </li>
              ))}
              {!audit.length && <li className="text-mute">No changes recorded.</li>}
            </ul>
          </Card>
        </>
      </Sections>{" "}
    </div>
  );
}
