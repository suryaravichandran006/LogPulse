"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AnalysisResult, DatasetSummary } from "@/lib/engine/types";
import type { OrganizationRecord, UserRecord, UserRole } from "@/db/store";
import { api } from "@/components/ui";

export interface WorkflowRow {
  status: string;
  owner: string | null;
  notes: { at: string; text: string; author?: string }[];
  reviewedRecs: string[];
  approvals?: Record<string, { status: string; by: string; role: string; at: string; comment?: string }>;
  updatedAt: string;
}
export type Analysis = AnalysisResult & { workflow: Record<string, WorkflowRow>; ingestionWarnings: string[] };
export type AsOfMode = "default" | "end" | number;
export type AuthUser = Omit<UserRecord, "passwordHash">;

interface AppCtx {
  user: AuthUser | null;
  org: OrganizationRecord | null;
  role: UserRole | null;
  authChecked: boolean;
  demoAuthEnabled: boolean;
  oidcEnabled: boolean;
  login: (email: string, password: string) => Promise<void>;
  demoLogin: (role: "admin" | "sre" | "analyst" | "viewer" | "sandbox") => Promise<void>;
  logout: () => Promise<void>;
  datasets: DatasetSummary[];
  datasetId: string;
  setDatasetId: (id: string) => void;
  asOfMode: AsOfMode;
  setAsOf: (m: AsOfMode) => void;
  horizon: number | null;
  setHorizon: (h: number | null) => void;
  analysis: Analysis | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
  rerun: () => Promise<void>;
  reloadDatasets: () => Promise<void>;
  theme: "dark" | "light";
  toggleTheme: () => void;
  replayActive: boolean;
  setReplayActive: (b: boolean) => void;
  evidenceId: string | null;
  openEvidence: (id: string | null) => void;
  url: (path: string, extra?: Record<string, string | number | undefined | null>) => string;
}

const Ctx = createContext<AppCtx>(null as unknown as AppCtx);
export const useApp = () => useContext(Ctx);

export function AppProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [org, setOrg] = useState<OrganizationRecord | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [demoAuthEnabled, setDemoAuthEnabled] = useState(true);
  const [oidcEnabled, setOidcEnabled] = useState(false);

  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [datasetId, setDatasetIdState] = useState<string>("demo-memory-leak");
  const [asOfMode, setAsOf] = useState<AsOfMode>("default");
  const [horizon, setHorizon] = useState<number | null>(null);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [replayActive, setReplayActive] = useState(false);
  const [evidenceId, openEvidence] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);

  const reloadDatasets = useCallback(async () => {
    const d = await api<{ items: DatasetSummary[] }>("/api/v1/datasets");
    setDatasets(d.items);
  }, []);

  // Bootstrap theme + auth session
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const t =
        (localStorage.getItem("lp-theme") as "dark" | "light") ||
        (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
      setTheme(t);
      document.documentElement.dataset.theme = t;
      const saved = localStorage.getItem("lp-dataset");
      if (saved) setDatasetIdState(saved);
    });
    api<{
      authenticated: boolean;
      user: AuthUser | null;
      org?: OrganizationRecord | null;
      demoAuthEnabled: boolean;
      oidcEnabled: boolean;
    }>("/api/v1/auth/me")
      .then((me) => {
        if (!active) return;
        setDemoAuthEnabled(me.demoAuthEnabled);
        setOidcEnabled(me.oidcEnabled);
        setUser(me.user);
        setOrg(me.org ?? null);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setAuthChecked(true);
      });
    return () => {
      active = false;
    };
  }, []);

  // Load datasets whenever authenticated user/org changes
  useEffect(() => {
    if (!authChecked || !user) return;
    let active = true;
    api<{ items: DatasetSummary[] }>("/api/v1/datasets")
      .then((d) => {
        if (active) setDatasets(d.items);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [authChecked, user]);

  const login = useCallback(async (email: string, password: string) => {
    await api<{ authenticated: boolean; user: AuthUser }>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    const me = await api<{ authenticated: boolean; user: AuthUser | null; org?: OrganizationRecord | null }>(
      "/api/v1/auth/me",
    );
    setUser(me.user);
    setOrg(me.org ?? null);
    setError(null);
    setVersion((v) => v + 1);
  }, []);

  const demoLogin = useCallback(async (role: "admin" | "sre" | "analyst" | "viewer" | "sandbox") => {
    await api<{ authenticated: boolean; user: AuthUser }>("/api/v1/auth/demo-login", {
      method: "POST",
      body: JSON.stringify({ role }),
    });
    const me = await api<{ authenticated: boolean; user: AuthUser | null; org?: OrganizationRecord | null }>(
      "/api/v1/auth/me",
    );
    setUser(me.user);
    setOrg(me.org ?? null);
    setError(null);
    setVersion((v) => v + 1);
  }, []);

  const logout = useCallback(async () => {
    try {
      await api("/api/v1/auth/logout", { method: "POST" });
    } catch {
      setError("Sign-out failed. Please retry from the account menu.");
      return;
    }
    openEvidence(null);
    setUser(null);
    setOrg(null);
    setAnalysis(null);
    setDatasets([]);
  }, []);

  const setDatasetId = useCallback(
    (id: string) => {
      if (id !== datasetId) {
        openEvidence(null);
        setAnalysis(null);
      }
      setDatasetIdState(id);
      localStorage.setItem("lp-dataset", id);
      setAsOf("default");
      setReplayActive(false);
    },
    [datasetId],
  );

  useEffect(() => {
    if (!authChecked || !user) return;
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    queueMicrotask(() => {
      if (!ac.signal.aborted) setLoading(true);
    });
    const q = new URLSearchParams({ dataset: datasetId });
    if (asOfMode === "end") q.set("asOf", "end");
    else if (typeof asOfMode === "number") q.set("asOf", String(asOfMode));
    if (horizon) q.set("horizon", String(horizon));
    fetch(`/api/v1/analysis?${q}`, { signal: ac.signal })
      .then(async (r) => {
        const d = await r.json();
        if (ac.signal.aborted) return;
        if (r.status === 401) {
          openEvidence(null);
          setAnalysis(null);
          setDatasets([]);
          setOrg(null);
          setUser(null);
          return;
        }
        if (!r.ok) throw new Error(d?.error?.message ?? `Analysis failed (${r.status})`);
        setAnalysis(d);
        setError(null);
      })
      .catch((e) => {
        if (e.name === "AbortError") return;
        if (/not found/i.test(e.message) && datasetId !== "demo-memory-leak") {
          setDatasetIdState("demo-memory-leak");
          localStorage.setItem("lp-dataset", "demo-memory-leak");
        }
        setError(e.message);
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
  }, [authChecked, user, datasetId, asOfMode, horizon, version]);

  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  const rerun = useCallback(async () => {
    setLoading(true);
    try {
      await api(`/api/v1/analysis/runs?dataset=${encodeURIComponent(datasetId)}`, { method: "POST" });
    } catch (e) {
      setError((e as Error).message);
      setLoading(false);
      return;
    }
    refresh();
  }, [datasetId, refresh]);
  const toggleTheme = useCallback(() => {
    const t = theme === "dark" ? "light" : "dark";
    setTheme(t);
    localStorage.setItem("lp-theme", t);
    document.documentElement.dataset.theme = t;
  }, [theme]);

  const url = useCallback(
    (path: string, extra: Record<string, string | number | undefined | null> = {}) => {
      const q = new URLSearchParams({ dataset: datasetId });
      if (analysis) q.set("asOf", String(analysis.asOfMs));
      if (horizon) q.set("horizon", String(horizon));
      for (const [k, v] of Object.entries(extra)) if (v != null && v !== "") q.set(k, String(v));
      return `/api/v1/${path}?${q}`;
    },
    [datasetId, analysis, horizon],
  );

  const role = user?.role ?? null;
  const value = useMemo(
    () => ({
      user,
      org,
      role,
      authChecked,
      demoAuthEnabled,
      oidcEnabled,
      login,
      demoLogin,
      logout,
      datasets,
      datasetId,
      setDatasetId,
      asOfMode,
      setAsOf,
      horizon,
      setHorizon,
      analysis,
      loading,
      error,
      refresh,
      rerun,
      reloadDatasets,
      theme,
      toggleTheme,
      replayActive,
      setReplayActive,
      evidenceId,
      openEvidence,
      url,
    }),
    [
      user,
      org,
      role,
      authChecked,
      demoAuthEnabled,
      oidcEnabled,
      login,
      demoLogin,
      logout,
      datasets,
      datasetId,
      setDatasetId,
      asOfMode,
      horizon,
      analysis,
      loading,
      error,
      refresh,
      rerun,
      reloadDatasets,
      theme,
      toggleTheme,
      replayActive,
      evidenceId,
      url,
    ],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
