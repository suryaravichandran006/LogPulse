/**
 * LogPulse AI versioned API (/api/v1).
 * Enforces server-side authentication, RBAC, multi-tenant org isolation, CSRF protection,
 * distributed rate limiting, request-size bounds, audit redaction, and safe advisory endpoints.
 */
import crypto from "node:crypto";
import type { NextRequest } from "next/server";
import { getStore } from "@/db/provider";
import type { UserRole } from "@/db/store";
import { answerQuestionAsync } from "@/lib/engine/advisor";
import { DEMO_DEFAULT_ID, demoScenarioId, getScenarioTruth } from "@/lib/engine/demo";
import { anomaliesCsv, incidentMarkdown, predictionsCsv, sanitizeJsonExport, toCsv } from "@/lib/engine/exporters";
import { availableWindows } from "@/lib/engine/features";
import { IngestError, LIMITS, previewText, type Mapping } from "@/lib/engine/ingest";
import { getLlmConfig } from "@/lib/engine/llm";
import { analyzeAt, coreAt, type PipelineContext } from "@/lib/engine/orchestrator";
import { redact } from "@/lib/engine/redact";
import type { AnalysisResult, LogEvent } from "@/lib/engine/types";
import * as app from "@/lib/server/app";
import {
  authenticateCredentials, authenticateRequest, clearSessionCookieHeaders, clientIp,
  createPkcePair, csrfTokenForSession, fetchOidcDiscovery, getOidcConfig, hasPermission,
  isDemoAuthEnabled, isSecureRequest, issueSession, OIDC_COOKIE, sealOidcTx,
  sessionCookieHeaders, unsealOidcTx, verifyOidcIdToken, verifyOriginAndCsrf,
  type AuthContext, type Permission,
} from "@/lib/server/auth";
import { logger, sanitizeForAudit } from "@/lib/server/logger";
import { getMetricsSnapshot, incCounter, recordHttpMetric } from "@/lib/server/metrics";
import { checkRateLimit } from "@/lib/server/rate-limit";

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cache-Control": "no-store",
};

function makeHeaders(extra: Record<string, string> = {}, cookies: string[] = []): Headers {
  const h = new Headers({ ...SECURITY_HEADERS, ...extra });
  for (const c of cookies) h.append("Set-Cookie", c);
  return h;
}

const json = (data: unknown, status = 200, extra: Record<string, string> = {}, cookies: string[] = []) =>
  Response.json(data, { status, headers: makeHeaders(extra, cookies) });

const fail = (status: number, code: string, message: string, extra: Record<string, string> = {}) =>
  json({ error: { code, message } }, status, extra);

const num = (v: string | null, d: number | null = null) => {
  if (v == null || v === "") return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

const MAX_JSON_BODY = 64 * 1024;
const MAX_UPLOAD_BODY = Math.ceil(LIMITS.maxBytes * 1.4);

function hasDangerousKeys(obj: unknown, depth = 0): boolean {
  if (!obj || typeof obj !== "object" || depth > 8) return false;
  if (Array.isArray(obj)) return obj.some((x) => hasDangerousKeys(x, depth + 1));
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") return true;
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      if (hasDangerousKeys((obj as Record<string, unknown>)[key], depth + 1)) return true;
    }
  }
  return false;
}

async function readJsonBody<T extends Record<string, unknown>>(req: NextRequest, maxBytes = MAX_JSON_BODY): Promise<T> {
  const lenHdr = req.headers.get("content-length");
  if (lenHdr && Number(lenHdr) > maxBytes) {
    throw new HttpError(413, "payload_too_large", `Request payload exceeds ${Math.round(maxBytes / 1024)} KB limit`);
  }
  const raw = await req.text();
  if (Buffer.byteLength(raw, "utf8") > maxBytes) {
    throw new HttpError(413, "payload_too_large", `Request payload exceeds ${Math.round(maxBytes / 1024)} KB limit`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "invalid_json", "Request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "invalid_body", "JSON object body required");
  }
  if (hasDangerousKeys(parsed)) {
    throw new HttpError(400, "invalid_body", "Disallowed object property key");
  }
  return parsed as T;
}

function requireAuth(auth: AuthContext | null): AuthContext {
  if (!auth) {
    incCounter("authFailures");
    throw new HttpError(401, "unauthorized", "Authentication required. Sign in via /api/v1/auth/login.");
  }
  return auth;
}

function requirePerm(auth: AuthContext | null, perm: Permission): AuthContext {
  const ctx = requireAuth(auth);
  if (!hasPermission(ctx.role, perm)) {
    throw new HttpError(403, "forbidden", `Role "${ctx.role}" lacks permission "${perm}".`);
  }
  return ctx;
}

function enforceCsrf(req: NextRequest, auth: AuthContext | null) {
  const res = verifyOriginAndCsrf(req, auth);
  if (!res.ok) {
    incCounter("csrfRejected");
    throw new HttpError(403, "csrf_failed", res.reason ?? "CSRF validation failed");
  }
}

async function audit(
  auth: AuthContext | null,
  req: NextRequest,
  action: string,
  resourceType: string,
  resourceId: string | null,
  status: "success" | "denied" | "error" = "success",
  details: Record<string, unknown> = {},
) {
  try {
    const store = await getStore();
    const safeResourceId = resourceId
      ? redact(resourceId.slice(0, 120), { emails: false, customPatterns: [] }).text
      : null;
    await store.appendAudit({
      orgId: auth?.orgId ?? "org-default",
      actorId: auth?.user.id ?? null,
      actorEmail: auth?.user.email ?? null,
      actorRole: auth?.role ?? null,
      action,
      resourceType,
      resourceId: safeResourceId,
      status,
      ip: clientIp(req),
      details: sanitizeForAudit(details),
    });
  } catch {
    /* audit is best-effort so core safety checks never crash */
  }
}

async function load(url: URL, orgId: string) {
  const config = await app.getConfig(orgId);
  const datasetId = url.searchParams.get("dataset") ?? DEMO_DEFAULT_ID;
  const ctx = await app.getContext(orgId, datasetId, config);
  if (!ctx) throw new HttpError(404, "dataset_not_found", `Dataset ${datasetId.slice(0, 60)} not found`);
  const a = url.searchParams.get("asOf");
  const asOf = a === "end" ? null : a ? num(a) : ctx.input.dataset.defaultAsOfMs ?? null;
  const horizon = num(url.searchParams.get("horizon"), null) ?? undefined;
  if (horizon !== undefined && (horizon < 5 || horizon > 240)) throw new HttpError(400, "invalid_horizon", "horizon must be between 5 and 240 minutes");
  const res = analyzeAt(ctx, asOf, horizon);
  return { config, ctx, res, datasetId, asOf };
}

function page<T>(items: T[], url: URL, defSize = 50) {
  const pageNo = Math.max(1, Math.min(10_000, Math.floor(num(url.searchParams.get("page"), 1) ?? 1)));
  const size = Math.min(500, Math.max(1, Math.floor(num(url.searchParams.get("pageSize"), defSize) ?? defSize)));
  return { items: items.slice((pageNo - 1) * size, pageNo * size), total: items.length, page: pageNo, pageSize: size };
}

// Safe, limited query syntax; never executes code or SQL.
function parseQuery(q: string) {
  const toks = q.slice(0, 300).match(/(?:[^\s"]+:"[^"]*"|"[^"]*"|\S+)/g) ?? [];
  const f: Record<string, string[]> = {};
  const free: string[] = [];
  for (const t of toks) {
    const m = /^(service|severity|message|trace|component|code|template|host|type):(.+)$/i.exec(t);
    if (m) (f[m[1].toLowerCase()] ??= []).push(m[2].replace(/^"|"$/g, "").toLowerCase());
    else free.push(t.replace(/^"|"$/g, "").toLowerCase());
  }
  return { f, free };
}

function lowerBoundTs(events: LogEvent[], target: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].timestamp < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function queryLogs(ctx: PipelineContext, res: AnalysisResult, url: URL) {
  const p = url.searchParams;
  const ids = p.get("ids");
  let list: LogEvent[];
  if (ids) {
    list = ids.split(",").slice(0, 60).map((i) => ctx.store.eventIndex.get(i)).filter((e): e is LogEvent => !!e && e.timestamp <= res.asOfMs + 1);
  } else if (p.get("related")) {
    const e = ctx.store.eventIndex.get(p.get("related")!);
    list = !e ? [] : ctx.input.events.filter((x) => x.timestamp <= res.asOfMs && x.event_type !== "metric" && ((e.trace_id && x.trace_id === e.trace_id) || (x.service_name === e.service_name && Math.abs(x.timestamp - e.timestamp) <= 60000))).slice(0, 200);
  } else {
    const { f, free } = parseQuery(p.get("q") ?? "");
    const sev = (p.get("severity") ?? "").split(",").filter(Boolean);
    const svc = (p.get("service") ?? "").split(",").filter(Boolean);
    const comp = p.get("component");
    const code = p.get("errorCode")?.toLowerCase();
    const trace = p.get("trace")?.toLowerCase();
    const tpl = p.get("template");
    const from = num(p.get("from"), -Infinity)!;
    const to = Math.min(num(p.get("to"), Infinity)!, res.asOfMs + 1);
    const anomalyOnly = p.get("anomalyOnly") === "1";
    const incidentOnly = p.get("incidentOnly") === "1";
    const includeMetrics = p.get("includeMetrics") === "1";
    const wins = res.anomalies.filter((a) => a.severity !== "info");
    const incs = res.incidents;
    const startIdx = Number.isFinite(from) ? lowerBoundTs(ctx.input.events, from) : 0;
    list = [];
    for (let idx = startIdx; idx < ctx.input.events.length; idx++) {
      const e = ctx.input.events[idx];
      if (e.timestamp > to) break;
      if (e.event_type === "metric" && !includeMetrics) continue;
      if (sev.length && !sev.includes(e.severity)) continue;
      if (svc.length && !svc.includes(e.service_name)) continue;
      if (comp && e.component !== comp) continue;
      if (code && (e.error_code ?? "").toLowerCase() !== code) continue;
      if (trace && !(e.trace_id ?? "").toLowerCase().includes(trace)) continue;
      if (tpl && e.template_id !== tpl) continue;
      if (f.service && !f.service.some((v) => e.service_name.toLowerCase().includes(v))) continue;
      if (f.severity && !f.severity.some((v) => v.split(",").includes(e.severity))) continue;
      if (f.message && !f.message.every((v) => e.message.toLowerCase().includes(v))) continue;
      if (f.trace && !f.trace.some((v) => (e.trace_id ?? "").toLowerCase().includes(v))) continue;
      if (f.component && !f.component.some((v) => (e.component ?? "").toLowerCase() === v)) continue;
      if (f.code && !f.code.some((v) => (e.error_code ?? "").toLowerCase() === v)) continue;
      if (f.template && !f.template.some((v) => e.template_id.toLowerCase() === v)) continue;
      if (f.host && !f.host.some((v) => (e.host ?? "").toLowerCase().includes(v))) continue;
      if (f.type && !f.type.some((v) => e.event_type === v)) continue;
      if (free.length && !free.every((v) => e.message.toLowerCase().includes(v) || e.service_name.toLowerCase().includes(v))) continue;
      if (anomalyOnly && !(e.severity !== "info" && e.severity !== "debug" && wins.some((a) => a.service === e.service_name && e.timestamp >= a.startMs && e.timestamp <= a.endMs))) continue;
      if (incidentOnly && !(e.severity !== "info" && e.severity !== "debug" && incs.some((i) => i.affectedServices.includes(e.service_name) && e.timestamp >= i.firstObservedMs && e.timestamp <= i.lastObservedMs + 300000))) continue;
      list.push(e);
    }
  }
  const dir = p.get("order") === "asc" ? 1 : -1;
  const sortKey = (["timestamp", "service_name", "severity", "event_type"].includes(p.get("sort") ?? "") ? p.get("sort") : "timestamp") as keyof LogEvent;
  if (sortKey !== "timestamp" || dir !== 1) {
    list = [...list].sort((a, b) => {
      const av = (a[sortKey] as string | number | null) ?? "";
      const bv = (b[sortKey] as string | number | null) ?? "";
      return (av < bv ? -1 : av > bv ? 1 : 0) * dir || a.timestamp - b.timestamp;
    });
  }
  const pg = page(list, url, 50);
  const facets = { services: ctx.store.services, severities: ["debug", "info", "warn", "error", "fatal", "unknown"], components: [...new Set(ctx.input.events.map((e) => e.component).filter(Boolean))].slice(0, 50) };
  const items = pg.items.map((e) => ({
    ...e,
    anomalyIds: res.anomalies.filter((a) => a.service === e.service_name && e.timestamp >= a.startMs && e.timestamp <= a.endMs && a.severity !== "info").map((a) => a.id),
    incidentIds: res.incidents.filter((i) => i.affectedServices.includes(e.service_name) && e.timestamp >= i.firstObservedMs && e.timestamp <= i.lastObservedMs + 300000).map((i) => i.id),
  }));
  return { ...pg, items, facets };
}

function replayScore(ctx: PipelineContext, datasetId: string, res: AnalysisResult) {
  const sc = demoScenarioId(datasetId);
  const truth = sc ? getScenarioTruth(sc) : null;
  if (!truth) return { available: false, reason: "Ground truth exists only for built-in scenarios." };
  const { store, config } = ctx;
  const baselineWindows = Math.floor((store.baselineEndMs - store.start) / store.windowMs);
  const availW = availableWindows(store, res.asOfMs);
  let firstAnomaly: number | null = null;
  let firstWarning: number | null = null;
  let firstForecast: number | null = null;
  let rootIdentified: boolean | null = null;
  let falseAlarmBeforeLabelledWarning = false;
  for (let k = baselineWindows + 1; k <= availW; k++) {
    const t = k >= store.nWindows ? store.end : store.start + k * store.windowMs;
    const c = coreAt(ctx, t);
    if (firstAnomaly == null) {
      const a = c.anomalies.filter((x) => x.severity !== "info");
      if (a.length) firstAnomaly = Math.min(...a.map((x) => x.confirmedAtMs));
    }
    const warn = c.incidents.some((i) => i.riskScore >= config.warningRiskThreshold);
    if (firstWarning == null && warn) {
      firstWarning = t;
      if (truth.warningStartMs != null && t < truth.warningStartMs) falseAlarmBeforeLabelledWarning = true;
      const inc = [...c.incidents].sort((x, y) => y.riskScore - x.riskScore)[0];
      if (truth.rootCauseService) rootIdentified = inc.hypotheses[0].service === truth.rootCauseService;
    }
    if (firstForecast == null && truth.rootCauseService && c.predictions.some((p) => p.status === "forecast" && p.withinHorizon && p.service === truth.rootCauseService && p.riskScore >= config.warningRiskThreshold)) firstForecast = t;
  }
  const lead = (a: number | null) => (a != null && truth.onsetMs != null ? Math.round(((truth.onsetMs - a) / 60000) * 10) / 10 : null);
  return {
    available: true,
    truth: { label: truth.label, hasIncident: truth.hasIncident, benign: truth.benign, rootCauseService: truth.rootCauseService, rootCauseType: truth.rootCauseType, warningStartMs: truth.warningStartMs, onsetMs: truth.onsetMs, recoveryEndMs: truth.recoveryEndMs },
    measured: {
      firstAnomalyMs: firstAnomaly, firstWarningMs: firstWarning, firstForecastMs: firstForecast, detectionLeadMin: lead(firstAnomaly), warningLeadMin: lead(firstWarning), forecastLeadMin: lead(firstForecast),
      onsetReached: truth.onsetMs != null && res.asOfMs >= truth.onsetMs, warnedBeforeOnset: truth.onsetMs != null && firstWarning != null ? firstWarning <= truth.onsetMs : null, rootCauseIdentifiedAtWarning: rootIdentified, falseAlarmBeforeLabelledWarning,
    },
  };
}

function allowedOidcRole(raw: string | undefined): UserRole {
  const r = (raw ?? "analyst").toLowerCase();
  if (r === "viewer" || r === "analyst" || r === "sre") return r;
  return "analyst";
}

async function handle(req: NextRequest, params: { path: string[] }) {
  const url = new URL(req.url);
  const [a = "", b = "", c = ""] = params.path;
  const m = req.method;
  const ip = clientIp(req);

  // Health (public)
  if (a === "health" && params.path.length === 1 && m === "GET") {
    const store = await getStore();
    const health = await store.healthCheck();
    const llm = getLlmConfig();
    return json(
      {
        ok: health.ok,
        service: "logpulse-ai",
        apiVersion: "v1",
        engine: "logpulse-engine/2.1.0",
        storageMode: health.mode,
        authMode: isDemoAuthEnabled() ? "demo-rbac" : "enforced-rbac",
        oidcEnabled: getOidcConfig().enabled,
        mode: llm.enabled ? `llm_assisted (${llm.provider}:${llm.model})` : "deterministic (no external LLM required)",
      },
      health.ok ? 200 : 503,
    );
  }

  // Distributed rate limiting
  const bucket = a === "auth" ? "auth" : a === "datasets" && m === "POST" ? "upload" : a === "advisor" ? "advisor" : "api";
  const maxReq = bucket === "auth" ? 30 : bucket === "upload" ? 20 : bucket === "advisor" ? 60 : undefined;
  const rl = await checkRateLimit(`${ip}|${bucket}`, maxReq);
  if (rl.unavailable) {
    return fail(503, "rate_limiter_unavailable", "Request admission is temporarily unavailable.", {
      "Retry-After": String(rl.retryAfterSec),
    });
  }
  if (!rl.allowed) {
    incCounter("rateLimitRejected");
    return fail(429, "rate_limit_exceeded", `Rate limit exceeded. Retry in ${rl.retryAfterSec}s.`, {
      "Retry-After": String(rl.retryAfterSec),
      "X-RateLimit-Limit": String(rl.limit),
      "X-RateLimit-Remaining": "0",
    });
  }

  // Authentication & OIDC routes
  if (a === "auth") {
    const store = await getStore();
    const llm = getLlmConfig();
    const oidc = getOidcConfig();

    if (b === "providers" && m === "GET") {
      return json({
        demoAuthEnabled: isDemoAuthEnabled(),
        oidcEnabled: oidc.enabled,
        llm: { provider: llm.provider, model: llm.model, enabled: llm.enabled },
      });
    }

    if (b === "me" && m === "GET") {
      const auth = await authenticateRequest(req);
      if (!auth) return json({ authenticated: false, user: null, demoAuthEnabled: isDemoAuthEnabled(), oidcEnabled: oidc.enabled });
      const org = await store.getOrganization(auth.orgId);
      const csrfToken = csrfTokenForSession(auth.session.id);
      return json(
        {
          authenticated: true,
          user: auth.user,
          org,
          role: auth.role,
          csrfToken,
          demoAuthEnabled: isDemoAuthEnabled(),
          oidcEnabled: oidc.enabled,
        },
        200,
      );
    }

    if (b === "login" && m === "POST") {
      enforceCsrf(req, null);
      const body = await readJsonBody<{ email?: unknown; password?: unknown }>(req, 16 * 1024);
      if (typeof body.email !== "string" || typeof body.password !== "string" || !body.email.trim() || !body.password) {
        return fail(400, "invalid_body", "email and password are required");
      }
      const user = await authenticateCredentials(body.email, body.password);
      if (!user) {
        incCounter("authFailures");
        await audit(null, req, "auth.login", "user", body.email.trim().toLowerCase(), "denied");
        return fail(401, "invalid_credentials", "Invalid email or password");
      }
      incCounter("authSuccesses");
      const issued = await issueSession(store, user, req);
      const { passwordHash: _ph, ...safeUser } = user;
      void _ph;
      await audit({ user: safeUser, session: issued.session, orgId: user.orgId, role: user.role, authMethod: "bearer" }, req, "auth.login", "session", issued.session.id, "success");
      return json(
        { authenticated: true, user: safeUser, token: issued.rawToken, csrfToken: issued.csrfToken },
        200,
        {},
        sessionCookieHeaders(issued.cookieValue, issued.csrfToken, req),
      );
    }

    if (b === "demo-login" && m === "POST") {
      enforceCsrf(req, null);
      if (!isDemoAuthEnabled()) return fail(403, "demo_auth_disabled", "Demo login is disabled in production or when LOGPULSE_AUTH_MODE=enforced");
      const body = await readJsonBody<{ role?: unknown }>(req, 4096);
      const roleReq = String(body.role ?? "admin");
      const emailMap: Record<string, string> = {
        admin: "admin@logpulse.local",
        sre: "sre@logpulse.local",
        analyst: "analyst@logpulse.local",
        viewer: "viewer@logpulse.local",
        sandbox: "sandbox@logpulse.local",
      };
      const email = emailMap[roleReq];
      if (!email) return fail(400, "invalid_role", "role must be admin|sre|analyst|viewer|sandbox");
      const user = await store.getUserByEmail(email);
      if (!user) return fail(404, "user_not_found", "Seeded demo user not found");
      incCounter("authSuccesses");
      const issued = await issueSession(store, user, req);
      const { passwordHash: _ph, ...safeUser } = user;
      void _ph;
      await audit({ user: safeUser, session: issued.session, orgId: user.orgId, role: user.role, authMethod: "bearer" }, req, "auth.demo_login", "session", issued.session.id, "success", { role: roleReq });
      return json(
        { authenticated: true, user: safeUser, token: issued.rawToken, csrfToken: issued.csrfToken },
        200,
        {},
        sessionCookieHeaders(issued.cookieValue, issued.csrfToken, req),
      );
    }

    if (b === "logout" && m === "POST") {
      const auth = await authenticateRequest(req);
      enforceCsrf(req, auth);
      if (auth) {
        await store.deleteSession(auth.session.id);
        await audit(auth, req, "auth.logout", "session", auth.session.id, "success");
      }
      return json({ ok: true }, 200, {}, clearSessionCookieHeaders(req));
    }

    if (b === "oidc" && c === "start" && m === "GET") {
      if (!oidc.enabled) return fail(501, "oidc_not_configured", "OIDC is not configured on this server.");
      const disc = await fetchOidcDiscovery(oidc.issuer).catch((e) => {
        throw new HttpError(502, "oidc_discovery_failed", (e as Error).message);
      });
      const pkce = createPkcePair();
      const target = new URL(disc.authorization_endpoint);
      target.searchParams.set("response_type", "code");
      target.searchParams.set("client_id", oidc.clientId);
      target.searchParams.set("redirect_uri", oidc.redirectUri);
      target.searchParams.set("scope", "openid email profile");
      target.searchParams.set("state", pkce.state);
      target.searchParams.set("nonce", pkce.nonce);
      target.searchParams.set("code_challenge", pkce.challenge);
      target.searchParams.set("code_challenge_method", "S256");
      const secure = isSecureRequest(req) ? "; Secure" : "";
      const txCookie = `${OIDC_COOKIE}=${sealOidcTx({ state: pkce.state, verifier: pkce.verifier, nonce: pkce.nonce })}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure}`;
      return new Response(null, { status: 302, headers: makeHeaders({ Location: target.toString() }, [txCookie]) });
    }

    if (b === "oidc" && c === "callback" && m === "GET") {
      if (!oidc.enabled) return fail(501, "oidc_not_configured", "OIDC is not configured on this server.");
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const rawTx = req.cookies.get(OIDC_COOKIE)?.value;
      const tx = rawTx ? unsealOidcTx(rawTx) : null;
      const secure = isSecureRequest(req) ? "; Secure" : "";
      const clearOidcCookie = `${OIDC_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
      if (!code || !state || !tx || tx.state.length !== state.length || !crypto.timingSafeEqual(Buffer.from(tx.state), Buffer.from(state))) {
        return json({ error: { code: "invalid_oidc_state", message: "Invalid or expired OIDC state" } }, 400, {}, [clearOidcCookie]);
      }
      const disc = await fetchOidcDiscovery(oidc.issuer).catch((e) => {
        throw new HttpError(502, "oidc_discovery_failed", (e as Error).message);
      });
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: oidc.redirectUri,
        client_id: oidc.clientId,
        code_verifier: tx.verifier,
      });
      if (oidc.clientSecret) form.set("client_secret", oidc.clientSecret);
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 8000);
      let tokRes: Response;
      try {
        tokRes = await fetch(disc.token_endpoint, {
          method: "POST",
          signal: ac.signal,
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form.toString(),
        });
      } finally {
        clearTimeout(timer);
      }
      const tok = (await tokRes.json().catch(() => ({}))) as { access_token?: string; id_token?: string };
      if (!tokRes.ok || !tok.id_token) {
        return json({ error: { code: "oidc_exchange_failed", message: "OIDC token exchange failed" } }, 401, {}, [clearOidcCookie]);
      }
      let claims: { sub: string; email: string; name: string; emailVerified: boolean };
      try {
        claims = await verifyOidcIdToken(tok.id_token, disc, oidc.clientId, tx.nonce);
      } catch (e) {
        await audit(null, req, "auth.oidc_denied", "oidc", null, "denied", { reason: (e as Error).message });
        return json({ error: { code: "invalid_id_token", message: (e as Error).message } }, 401, {}, [clearOidcCookie]);
      }

      const boundSub = `${disc.issuer.replace(/\/$/, "")}|${claims.sub}`;
      let user = await store.getUserByOidcSub(boundSub);
      if (!user) {
        // Prevent insecure email-based account linking to an existing unlinked or different-sub user
        const existingByEmail = await store.getUserByEmail(claims.email);
        if (existingByEmail) {
          await audit(null, req, "auth.oidc_conflict", "user", existingByEmail.id, "denied", { reason: "email_exists_without_matching_oidc_sub" });
          return json(
            {
              error: {
                code: "oidc_account_conflict",
                message: "An existing account with this email is not linked to this SSO identity. Contact an administrator.",
              },
            },
            409,
            {},
            [clearOidcCookie],
          );
        }
        const defOrg = process.env.OIDC_DEFAULT_ORG || "org-default";
        const org = await store.getOrganization(defOrg);
        if (!org) {
          await store.upsertOrganization({ id: defOrg, name: defOrg, slug: defOrg, retentionDays: 30 });
        }
        const defRole = allowedOidcRole(process.env.OIDC_DEFAULT_ROLE);
        user = await store.upsertUser({
          id: `usr_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
          orgId: defOrg,
          email: claims.email,
          name: claims.name,
          role: defRole,
          passwordHash: null,
          oidcSub: boundSub,
          active: true,
        });
      }
      if (!user.active) {
        return json({ error: { code: "account_disabled", message: "User account is disabled" } }, 403, {}, [clearOidcCookie]);
      }
      const issued = await issueSession(store, user, req);
      const { passwordHash: _ph, ...safeUser } = user;
      void _ph;
      await audit({ user: safeUser, session: issued.session, orgId: user.orgId, role: user.role, authMethod: "cookie" }, req, "auth.oidc_login", "session", issued.session.id, "success");
      return new Response(null, {
        status: 302,
        headers: makeHeaders(
          { Location: "/" },
          [...sessionCookieHeaders(issued.cookieValue, issued.csrfToken, req), clearOidcCookie],
        ),
      });
    }

    if (b === "users") {
      const auth = requirePerm(await authenticateRequest(req), "users:manage");
      enforceCsrf(req, auth);
      if (!c && m === "GET") {
        const list = (await store.listUsers(auth.orgId)).map(({ passwordHash: _ph, ...u }) => {
          void _ph;
          return u;
        });
        return json({ items: list, orgId: auth.orgId });
      }
      if (c && m === "PATCH") {
        const body = await readJsonBody<{ role?: unknown; active?: unknown }>(req, 8192);
        const role = body.role as UserRole | undefined;
        if (!role || !["admin", "sre", "analyst", "viewer"].includes(role)) {
          return fail(400, "invalid_role", "role must be admin|sre|analyst|viewer");
        }
        if (c === auth.user.id && (role !== "admin" || body.active === false)) {
          return fail(400, "self_modification_denied", "Administrators cannot demote or deactivate their own active session.");
        }
        const updated = await store.updateUserRole(c, auth.orgId, role, typeof body.active === "boolean" ? body.active : undefined);
        if (!updated) return fail(404, "user_not_found", "User not found in your organization");
        await audit(auth, req, "users.update_role", "user", c, "success", { role, active: updated.active });
        const { passwordHash: _ph, ...safe } = updated;
        void _ph;
        return json({ user: safe });
      }
    }
  }

  // All remaining routes require an authenticated session and CSRF validation for mutations
  const auth = requireAuth(await authenticateRequest(req));
  enforceCsrf(req, auth);
  const orgId = auth.orgId;

  if (a === "metrics" && m === "GET") {
    requirePerm(auth, "metrics:read");
    return json(getMetricsSnapshot());
  }

  if (a === "audit" && m === "GET") {
    requirePerm(auth, "audit:read");
    const store = await getStore();
    return json({ items: await store.listAudit(orgId, 100), orgId });
  }

  if (a === "retention" && b === "purge" && m === "POST") {
    requirePerm(auth, "retention:purge");
    const res = await app.purgeRetention(orgId);
    await audit(auth, req, "retention.purge", "dataset", null, "success", res);
    return json({ ok: true, ...res });
  }

  if (a === "jobs") {
    if (!b && m === "GET") {
      requirePerm(auth, "read");
      return json({ items: await app.listJobs(orgId) });
    }
    if (b === "evaluation" && m === "POST") {
      requirePerm(auth, "evaluation:run");
      const config = await app.getConfig(orgId);
      const job = await app.startEvaluationJob(orgId, config, auth.user.id);
      await audit(auth, req, "jobs.start_evaluation", "job", job.id, "success");
      return json(job, 202);
    }
    if (b && c === "cancel" && m === "POST") {
      requirePerm(auth, "evaluation:run");
      const job = await app.cancelJob(orgId, b);
      if (!job) return fail(404, "job_not_found", "Job not found");
      await audit(auth, req, "jobs.cancel", "job", b, "success");
      return json(job);
    }
    if (b && !c && m === "GET") {
      requirePerm(auth, "read");
      const job = await app.getJob(orgId, b);
      return job ? json(job) : fail(404, "job_not_found", "Job not found");
    }
  }

  if (a === "datasets") {
    const config = await app.getConfig(orgId);
    if (!b && m === "GET") {
      requirePerm(auth, "read");
      return json({ items: await app.listDatasets(orgId), defaultDatasetId: DEMO_DEFAULT_ID, limits: { maxBytes: LIMITS.maxBytes, maxLines: LIMITS.maxLines } });
    }
    if (!b && m === "POST") {
      requirePerm(auth, "datasets:upload");
      const body = await readJsonBody<{ name?: unknown; filename?: unknown; content?: unknown; mapping?: unknown; retentionDays?: unknown }>(req, MAX_UPLOAD_BODY);
      if (typeof body.content !== "string" || typeof body.filename !== "string") return fail(400, "invalid_body", "filename and content (string) are required");
      const filename = body.filename.split(/[\\/]/).pop()!.slice(0, 120);
      if (!/\.(log|txt|csv|tsv|json|jsonl|ndjson|out)$/i.test(filename)) return fail(415, "unsupported_type", "Supported file types: .log .txt .csv .tsv .json .jsonl .ndjson .out");
      if (Buffer.byteLength(body.content, "utf8") > LIMITS.maxBytes) return fail(413, "file_too_large", `File exceeds ${LIMITS.maxBytes / 1048576} MB limit`);
      if (url.searchParams.get("preview") === "1") return json(previewText(body.content, filename, config.redaction));
      const mapping = body.mapping && typeof body.mapping === "object" && !Array.isArray(body.mapping) ? (body.mapping as Mapping) : undefined;
      const retentionDays = body.retentionDays !== undefined ? Number(body.retentionDays) : undefined;
      const out = await app.createUpload(orgId, { name: String(body.name ?? filename), filename, content: body.content, mapping, retentionDays }, config, auth.user.id);
      await audit(auth, req, "datasets.upload", "dataset", out.summary.id, "success", { eventCount: out.summary.eventCount, redactions: out.report.redactions });
      return json(out, 201);
    }
    if (b && m === "GET") {
      requirePerm(auth, "read");
      const ctx = await app.getContext(orgId, b, config);
      if (!ctx) return fail(404, "dataset_not_found", "Dataset not found");
      return json({ dataset: ctx.input.dataset, report: ctx.input.report, services: ctx.store.services, templates: [...ctx.store.templates.values()].sort((x, y) => y.count - x.count).slice(0, 25), baselineEndMs: ctx.store.baselineEndMs, rangeStart: ctx.store.start, rangeEnd: ctx.store.end });
    }
    if (b && m === "DELETE") {
      requirePerm(auth, "datasets:delete");
      if (b.startsWith("demo-") || b.startsWith("loghub-")) return fail(400, "demo_not_deletable", "Built-in demo/benchmark datasets cannot be deleted. Use “Reset demo state” instead.");
      const ok = await app.deleteDataset(orgId, b);
      if (ok) await audit(auth, req, "datasets.delete", "dataset", b, "success");
      return ok ? json({ deleted: b }) : fail(404, "dataset_not_found", "Dataset not found");
    }
  }

  if (a === "analysis") {
    if (b === "runs" && c && m === "GET") {
      requirePerm(auth, "read");
      const r = await app.getRun(orgId, c);
      return r ? json(r) : fail(404, "run_not_found", "Run not found");
    }
    if (b === "runs" && !c && m === "GET") {
      requirePerm(auth, "read");
      return json({ items: await app.listRuns(orgId, url.searchParams.get("dataset") ?? undefined) });
    }
    if ((b === "runs" && m === "POST") || (!b && m === "GET")) {
      if (m === "POST") {
        requirePerm(auth, "analysis:run");
        app.invalidateDataset(orgId, url.searchParams.get("dataset") ?? DEMO_DEFAULT_ID);
      } else {
        requirePerm(auth, "read");
      }
      incCounter("analysisRuns");
      const { res, ctx, datasetId } = await load(url, orgId);
      await app.recordRun(orgId, { runId: res.run.runId, datasetId, configHash: res.run.configHash }, { asOfMs: res.asOfMs, input: res.run.inputSummary, output: res.run.outputSummary, status: res.run.status, agents: res.agents.map((x) => ({ agent: x.agent, status: x.status, durationMs: x.durationMs })) });
      const workflow = await app.getWorkflow(orgId, datasetId);
      return json({ ...res, workflow, ingestionWarnings: ctx.input.report.warnings }, m === "POST" ? 201 : 200);
    }
  }

  if (a === "replay" && b === "score" && m === "GET") {
    requirePerm(auth, "read");
    const { ctx, res, datasetId } = await load(url, orgId);
    return json(replayScore(ctx, datasetId, res));
  }

  if (a === "logs" && m === "GET") {
    requirePerm(auth, "read");
    const { ctx, res } = await load(url, orgId);
    return json(queryLogs(ctx, res, url));
  }

  if (["services", "anomalies", "incidents", "predictions", "recommendations", "topology", "evidence", "agents"].includes(a)) {
    const { res, ctx, datasetId, config } = await load(url, orgId);
    const p = url.searchParams;
    if (a === "services") {
      requirePerm(auth, "read");
      if (b) {
        const s = res.services.find((x) => x.service === b);
        return s ? json({ ...s, anomalies: res.anomalies.filter((x) => x.service === b), predictions: res.predictions.filter((x) => x.service === b) }) : fail(404, "service_not_found", "Service not found");
      }
      return json(page(res.services, url, 100));
    }
    if (a === "anomalies") {
      requirePerm(auth, "read");
      let l = res.anomalies;
      if (p.get("service")) l = l.filter((x) => x.service === p.get("service"));
      if (p.get("severity")) l = l.filter((x) => x.severity === p.get("severity"));
      if (p.get("category")) l = l.filter((x) => x.category === p.get("category"));
      return json(page(l, url));
    }
    if (a === "incidents") {
      const wf = await app.getWorkflow(orgId, datasetId);
      if (b && c === "simulate" && m === "POST") {
        requirePerm(auth, "recommendations:approve");
        const inc = res.incidents.find((i) => i.id === b);
        if (!inc) return fail(404, "incident_not_found", "Incident not found at this analysis time");
        const body = await readJsonBody<{ recommendationId?: unknown; comment?: unknown }>(req, 16 * 1024);
        const recId = String(body.recommendationId ?? "");
        const rec = res.recommendations.find((r) => r.id === recId && r.incidentId === b);
        if (!rec) return fail(404, "recommendation_not_found", "Recommendation not found");
        const comment = redact(String(body.comment ?? "Advisory dry-run simulated; production infrastructure untouched."), config.redaction).text;
        const updatedWf = await app.patchWorkflow(orgId, datasetId, b, { approveRec: { id: recId, status: "simulated", comment } }, { id: auth.user.id, email: auth.user.email, role: auth.role });
        await audit(auth, req, "recommendation.simulate", "recommendation", recId, "success", { incidentId: b, action: rec.action });
        return json({
          simulated: true,
          advisoryOnly: true,
          message: `Dry-run simulation complete for "${rec.action}". Expected outcome: ${rec.expectedOutcome}. No production infrastructure was modified.`,
          workflow: updatedWf,
        });
      }
      if (b && m === "PATCH") {
        if (!res.incidents.some((i) => i.id === b)) return fail(404, "incident_not_found", "Incident not found at this analysis time");
        const body = await readJsonBody<Record<string, unknown>>(req, 32 * 1024);
        const statusStr = typeof body.status === "string" ? body.status : undefined;
        const needsSre = Boolean(body.approveRec) || (statusStr !== undefined && statusStr !== "investigating") || body.owner !== undefined;
        requirePerm(auth, needsSre ? "incidents:workflow" : "incidents:investigate");
        if (body.approveRec) requirePerm(auth, "recommendations:approve");
        const safeNote = typeof body.note === "string" ? redact(body.note, config.redaction).text : undefined;
        const workflow = await app.patchWorkflow(
          orgId,
          datasetId,
          b,
          { ...(body as Parameters<typeof app.patchWorkflow>[3]), ...(safeNote !== undefined ? { note: safeNote } : {}) },
          { id: auth.user.id, email: auth.user.email, role: auth.role },
        );
        await audit(auth, req, "incident.workflow_update", "incident", b, "success", { status: statusStr, approveRec: body.approveRec });
        return json({ workflow });
      }
      requirePerm(auth, "read");
      if (b) {
        const i = res.incidents.find((x) => x.id === b);
        return i ? json({ incident: i, workflow: wf[b] ?? null, recommendations: res.recommendations.filter((r) => r.incidentId === b), anomalies: res.anomalies.filter((x) => i.anomalyIds.includes(x.id)), predictions: res.predictions.filter((x) => x.incidentId === b) }) : fail(404, "incident_not_found", "Incident not found at this analysis time");
      }
      let l = res.incidents.map((i) => ({ ...i, graph: undefined, workflow: wf[i.id] ?? null }));
      if (p.get("severity")) l = l.filter((x) => x.severity === p.get("severity"));
      return json(page(l, url));
    }
    if (a === "predictions") {
      requirePerm(auth, "read");
      let l = res.predictions;
      if (p.get("service")) l = l.filter((x) => x.service === p.get("service"));
      return json({ ...page(l, url), risks: res.services.map((s) => s.risk), horizonMinutes: num(p.get("horizon"), ctx.config.forecastHorizonMinutes) });
    }
    if (a === "recommendations") {
      requirePerm(auth, "read");
      return json(page(p.get("incident") ? res.recommendations.filter((r) => r.incidentId === p.get("incident")) : res.recommendations, url));
    }
    if (a === "topology") {
      requirePerm(auth, "read");
      return json(res.topology);
    }
    if (a === "agents") {
      requirePerm(auth, "read");
      return json({ runs: res.agents, run: res.run });
    }
    if (a === "evidence") {
      requirePerm(auth, "read");
      if (!b) return fail(400, "missing_id", "evidence id required");
      const ev = res.evidence[b];
      if (!ev) return fail(404, "evidence_not_found", "Evidence not found");
      const events = ev.eventIds.map((i) => ctx.store.eventIndex.get(i)).filter((e): e is LogEvent => !!e && e.timestamp <= res.asOfMs + 1);
      return json({ evidence: ev, events, anomaly: ev.anomalyId ? res.anomalies.find((x) => x.id === ev.anomalyId) ?? null : null });
    }
  }

  if (a === "advisor" && b === "query" && m === "POST") {
    requirePerm(auth, "advisor:query");
    const body = await readJsonBody<{ question?: unknown; incidentId?: unknown; service?: unknown; history?: unknown; allowLlm?: unknown }>(req, 32 * 1024);
    if (typeof body.question !== "string" || !body.question.trim()) return fail(400, "invalid_body", "question (string) is required");
    const { res, config } = await load(url, orgId);
    const evaluation = await app.getEvaluation(orgId, config);
    const history = Array.isArray(body.history)
      ? body.history
          .slice(-6)
          .filter((h): h is { role: string; text: string } => Boolean(h && typeof h === "object" && typeof (h as { text?: unknown }).text === "string"))
          .map((h) => ({ role: String(h.role ?? "user").slice(0, 16), text: String(h.text).slice(0, 500) }))
      : undefined;
    const ans = await answerQuestionAsync(body.question, res, {
      incidentId: typeof body.incidentId === "string" ? body.incidentId : undefined,
      service: typeof body.service === "string" ? body.service : undefined,
      evaluation,
      history,
      allowLlm: body.allowLlm !== false,
      redaction: config.redaction,
    });
    const llmCfg = getLlmConfig();
    await audit(auth, req, "advisor.query", "advisor", typeof body.incidentId === "string" ? body.incidentId : null, "success", { intent: ans.intent, mode: ans.mode, injectionFlagged: !!ans.promptInjectionFlagged });
    return json({
      ...ans,
      llm: {
        connected: ans.mode === "llm_assisted",
        configured: llmCfg.enabled,
        provider: ans.provider ?? llmCfg.provider,
        model: ans.model ?? llmCfg.model,
        note: ans.mode === "llm_assisted"
          ? `LLM-assisted synthesis (${llmCfg.provider}: ${llmCfg.model}) grounded on redacted retrieved evidence.`
          : "Deterministic evidence-grounded engine; no external LLM is used.",
      },
    });
  }

  if (a === "evaluation") {
    const config = await app.getConfig(orgId);
    if (b === "runs" && m === "POST") {
      requirePerm(auth, "evaluation:run");
      const out = await app.runEvaluation(orgId, config);
      await audit(auth, req, "evaluation.run", "evaluation", out.configHash, "success");
      return json(out, 201);
    }
    if (b === "results" && m === "GET") {
      requirePerm(auth, "read");
      const r = await app.getEvaluation(orgId, config);
      return json(r ? { evaluated: true, result: r } : { evaluated: false, result: null, message: "Not evaluated for the current configuration. Run an evaluation." });
    }
  }

  if (a === "settings") {
    if (!b && m === "GET") {
      requirePerm(auth, "read");
      return json({ config: await app.getConfig(orgId), audit: await app.configAuditLog(orgId), orgId });
    }
    if (!b && m === "PATCH") {
      requirePerm(auth, "settings:write");
      const body = await readJsonBody<Record<string, unknown>>(req, 64 * 1024);
      const r = await app.saveConfig(orgId, body, { id: auth.user.id, email: auth.user.email });
      if (r.errors.length) return json({ error: { code: "validation_failed", message: "Invalid configuration", details: r.errors } }, 422);
      await audit(auth, req, "settings.update", "settings", orgId, "success", { version: r.config.version });
      return json({ config: r.config });
    }
    if (b === "reset" && m === "POST") {
      requirePerm(auth, "settings:write");
      const cfg = await app.resetConfig(orgId, { id: auth.user.id, email: auth.user.email });
      await audit(auth, req, "settings.reset", "settings", orgId, "success");
      return json({ config: cfg });
    }
  }

  if (a === "feedback") {
    if (m === "GET") {
      requirePerm(auth, "read");
      const items = await app.listFeedback(orgId, url.searchParams.get("dataset") ?? undefined);
      return json({ items, labels: app.FEEDBACK_LABELS, insights: app.summarizeFeedbackInsights(items) });
    }
    if (m === "POST") {
      requirePerm(auth, "feedback:write");
      const body = await readJsonBody<{ datasetId?: unknown; targetType?: unknown; targetId?: unknown; label?: unknown; comment?: unknown }>(req, 16 * 1024);
      const dsId = String(body.datasetId ?? "");
      if (!/^[\w.-]{1,80}$/.test(dsId)) return fail(400, "invalid_dataset", "Invalid datasetId");
      const cfg = await app.getConfig(orgId);
      const ctx = await app.getContext(orgId, dsId, cfg);
      if (!ctx) return fail(404, "dataset_not_found", "Dataset not found in your organization");
      const safeComment = typeof body.comment === "string" ? redact(body.comment, cfg.redaction).text : undefined;
      await app.addFeedback(orgId, { datasetId: dsId, targetType: String(body.targetType ?? ""), targetId: String(body.targetId ?? ""), label: String(body.label ?? ""), comment: safeComment }, auth.user.id);
      await audit(auth, req, "feedback.submit", String(body.targetType ?? ""), String(body.targetId ?? ""), "success", { label: body.label });
      return json({ ok: true, note: "Stored for evaluation & threshold-advisory insights; thresholds are not mutated automatically." }, 201);
    }
  }

  if (a === "demo" && b === "reset" && m === "POST") {
    requirePerm(auth, "demo:reset");
    await app.resetDemoState(orgId);
    await app.resetConfig(orgId, { id: auth.user.id, email: auth.user.email });
    await audit(auth, req, "demo.reset", "org", orgId, "success");
    return json({ ok: true });
  }

  if (a === "export" && m === "GET") {
    requirePerm(auth, "read");
    const type = url.searchParams.get("type") ?? "";
    const config = await app.getConfig(orgId);
    const hdr = (name: string, ct: string) =>
      makeHeaders({ "Content-Type": `${ct}; charset=utf-8`, "Content-Disposition": `attachment; filename="${name.replace(/[^a-zA-Z0-9._-]/g, "_")}"` });
    await audit(auth, req, "export.download", "export", type, "success", { format: url.searchParams.get("format") ?? "default" });
    if (type === "evaluation") {
      const r = await app.getEvaluation(orgId, config);
      if (!r) return fail(404, "not_evaluated", "No evaluation results yet");
      if (url.searchParams.get("format") === "json") {
        return new Response(JSON.stringify(sanitizeJsonExport(r, config.redaction), null, 2), { headers: hdr("evaluation.json", "application/json") });
      }
      return new Response(
        toCsv(
          r.scenarios.map((s) => ({
            scenario: s.scenarioId,
            has_incident: s.hasIncident,
            warning_lead_min: s.logpulse.leadMin,
            anomaly_lead_min: s.detectionLeadMin,
            static_lead_min: s.staticBaseline.leadMin,
            root_top1: s.rootTop1AtOnset,
            root_top3: s.rootTop3AtOnset,
            lp_fp_steps: s.logpulse.falseAlertSteps,
            static_fp_steps: s.staticBaseline.falseAlertSteps,
          })),
          config.redaction,
        ),
        { headers: hdr("evaluation.csv", "text/csv") },
      );
    }
    const { res, ctx, datasetId } = await load(url, orgId);
    if (type === "anomalies") return new Response(anomaliesCsv(res, config.redaction), { headers: hdr("anomalies.csv", "text/csv") });
    if (type === "predictions") {
      return url.searchParams.get("format") === "json"
        ? new Response(JSON.stringify(sanitizeJsonExport(res.predictions, config.redaction), null, 2), { headers: hdr("predictions.json", "application/json") })
        : new Response(predictionsCsv(res, config.redaction), { headers: hdr("predictions.csv", "text/csv") });
    }
    if (type === "recommendations") {
      return new Response(JSON.stringify(sanitizeJsonExport(res.recommendations, config.redaction), null, 2), { headers: hdr("recommendations.json", "application/json") });
    }
    if (type === "incident") {
      const inc = res.incidents.find((i) => i.id === url.searchParams.get("id"));
      if (!inc) return fail(404, "incident_not_found", "Incident not found");
      const wf = (await app.getWorkflow(orgId, datasetId))[inc.id];
      if (url.searchParams.get("format") === "json") {
        return new Response(
          JSON.stringify(sanitizeJsonExport({ incident: inc, workflow: wf ?? null, recommendations: res.recommendations.filter((r) => r.incidentId === inc.id) }, config.redaction), null, 2),
          { headers: hdr(`${inc.id}.json`, "application/json") },
        );
      }
      return new Response(incidentMarkdown(res, inc, wf, config.redaction), { headers: hdr(`${inc.id}.md`, "text/markdown") });
    }
    if (type === "logs") {
      const evs = ctx.input.events.filter((e) => e.timestamp <= res.asOfMs).slice(0, 50000);
      if (url.searchParams.get("format") === "json") {
        return new Response(JSON.stringify(sanitizeJsonExport(evs, config.redaction)), { headers: hdr("normalized-logs.json", "application/json") });
      }
      return new Response(
        toCsv(
          evs.map((e) => ({
            event_id: e.event_id,
            timestamp: new Date(e.timestamp).toISOString(),
            service_name: e.service_name,
            severity: e.severity,
            event_type: e.event_type,
            message: e.message,
            template_id: e.template_id,
            trace_id: e.trace_id,
            span_id: e.span_id,
            host: e.host,
            duration_ms: e.duration_ms,
            status_code: e.status_code,
            error_code: e.error_code,
            cpu_usage: e.cpu_usage,
            memory_usage: e.memory_usage,
            error_rate: e.error_rate,
            response_time: e.response_time,
          })),
          config.redaction,
        ),
        { headers: hdr("normalized-logs.csv", "text/csv") },
      );
    }
    return fail(400, "unknown_export", "type must be incident|anomalies|predictions|recommendations|evaluation|logs");
  }

  return fail(404, "not_found", `No route for ${m} /api/v1/${params.path.join("/")}`);
}

export async function route(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const t0 = performance.now();
  const requestId = req.headers.get("x-request-id")?.slice(0, 64) || crypto.randomUUID().slice(0, 12);
  const resolved = await ctx.params;
  const routeGroup = resolved.path.slice(0, 2).join("/") || "root";
  let response: Response;
  try {
    response = await handle(req, resolved);
  } catch (e) {
    if (e instanceof HttpError) {
      response = fail(e.status, e.code, e.message);
    } else if (e instanceof IngestError) {
      response = fail(e.status, "ingest_error", e.message);
    } else {
      incCounter("unhandledErrors");
      logger.error("Unhandled API error", { requestId, method: req.method, routeGroup, err: e });
      response = fail(500, "internal_error", "Internal error");
    }
  }
  const durationMs = Math.round((performance.now() - t0) * 10) / 10;
  recordHttpMetric(routeGroup, req.method, response.status, durationMs);
  if (response.status >= 500) {
    logger.warn("API 5xx response", { requestId, method: req.method, routeGroup, status: response.status, durationMs });
  }
  const headers = new Headers(response.headers);
  headers.set("X-Request-Id", requestId);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
