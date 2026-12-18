/**
 * LogPulse AI versioned API (/api/v1).
 * Enforces server-side authentication, RBAC, multi-tenant org isolation, rate limiting,
 * audit logging, secret redaction, and safe advisory-only endpoints.
 */
import crypto from "node:crypto";
import type { NextRequest } from "next/server";
import { getStore } from "@/db/provider";
import type { UserRole } from "@/db/store";
import { answerQuestionAsync } from "@/lib/engine/advisor";
import { DEMO_DEFAULT_ID, demoScenarioId, getScenarioTruth } from "@/lib/engine/demo";
import { anomaliesCsv, incidentMarkdown, predictionsCsv, toCsv } from "@/lib/engine/exporters";
import { IngestError, LIMITS, previewText, type Mapping } from "@/lib/engine/ingest";
import { getLlmConfig } from "@/lib/engine/llm";
import { analyzeAt, coreAt, type PipelineContext } from "@/lib/engine/orchestrator";
import { availableWindows } from "@/lib/engine/features";
import type { AnalysisResult, LogEvent } from "@/lib/engine/types";
import * as app from "@/lib/server/app";
import {
  authenticateCredentials, authenticateRequest, clearSessionCookieHeader, clientIp,
  createPkcePair, getOidcConfig, hasPermission, isDemoAuthEnabled, issueSession, OIDC_COOKIE,
  sealOidcTx, sessionCookieHeader, unsealOidcTx, type AuthContext, type Permission,
} from "@/lib/server/auth";
import { checkRateLimit } from "@/lib/server/rate-limit";

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers });
const fail = (status: number, code: string, message: string, headers: Record<string, string> = {}) =>
  json({ error: { code, message } }, status, headers);

const num = (v: string | null, d: number | null = null) => {
  if (v == null || v === "") return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

function requireAuth(auth: AuthContext | null): AuthContext {
  if (!auth) throw new HttpError(401, "unauthorized", "Authentication required. Sign in via /api/v1/auth/login.");
  return auth;
}

function requirePerm(auth: AuthContext | null, perm: Permission): AuthContext {
  const ctx = requireAuth(auth);
  if (!hasPermission(ctx.role, perm)) {
    throw new HttpError(403, "forbidden", `Role "${ctx.role}" lacks permission "${perm}".`);
  }
  return ctx;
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
    await store.appendAudit({
      orgId: auth?.orgId ?? "org-default",
      actorId: auth?.user.id ?? null,
      actorEmail: auth?.user.email ?? null,
      actorRole: auth?.role ?? null,
      action,
      resourceType,
      resourceId,
      status,
      ip: clientIp(req),
      details,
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
  const pageNo = Math.max(1, num(url.searchParams.get("page"), 1) ?? 1);
  const size = Math.min(500, Math.max(1, num(url.searchParams.get("pageSize"), defSize) ?? defSize));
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
    list = ctx.input.events.filter((e) => {
      if (e.timestamp > to || e.timestamp < from) return false;
      if (e.event_type === "metric" && !includeMetrics) return false;
      if (sev.length && !sev.includes(e.severity)) return false;
      if (svc.length && !svc.includes(e.service_name)) return false;
      if (comp && e.component !== comp) return false;
      if (code && (e.error_code ?? "").toLowerCase() !== code) return false;
      if (trace && !(e.trace_id ?? "").toLowerCase().includes(trace)) return false;
      if (tpl && e.template_id !== tpl) return false;
      if (f.service && !f.service.some((v) => e.service_name.toLowerCase().includes(v))) return false;
      if (f.severity && !f.severity.some((v) => v.split(",").includes(e.severity))) return false;
      if (f.message && !f.message.every((v) => e.message.toLowerCase().includes(v))) return false;
      if (f.trace && !f.trace.some((v) => (e.trace_id ?? "").toLowerCase().includes(v))) return false;
      if (f.component && !f.component.some((v) => (e.component ?? "").toLowerCase() === v)) return false;
      if (f.code && !f.code.some((v) => (e.error_code ?? "").toLowerCase() === v)) return false;
      if (f.template && !f.template.some((v) => e.template_id.toLowerCase() === v)) return false;
      if (f.host && !f.host.some((v) => (e.host ?? "").toLowerCase().includes(v))) return false;
      if (f.type && !f.type.some((v) => e.event_type === v)) return false;
      if (free.length && !free.every((v) => e.message.toLowerCase().includes(v) || e.service_name.toLowerCase().includes(v))) return false;
      if (anomalyOnly && !(e.severity !== "info" && e.severity !== "debug" && wins.some((a) => a.service === e.service_name && e.timestamp >= a.startMs && e.timestamp <= a.endMs))) return false;
      if (incidentOnly && !(e.severity !== "info" && e.severity !== "debug" && incs.some((i) => i.affectedServices.includes(e.service_name) && e.timestamp >= i.firstObservedMs && e.timestamp <= i.lastObservedMs + 300000))) return false;
      return true;
    });
  }
  const dir = p.get("order") === "asc" ? 1 : -1;
  const sortKey = (["timestamp", "service_name", "severity", "event_type"].includes(p.get("sort") ?? "") ? p.get("sort") : "timestamp") as keyof LogEvent;
  list = [...list].sort((a, b) => {
    const av = (a[sortKey] as string | number | null) ?? "";
    const bv = (b[sortKey] as string | number | null) ?? "";
    return (av < bv ? -1 : av > bv ? 1 : 0) * dir || a.timestamp - b.timestamp;
  });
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

async function handle(req: NextRequest, params: { path: string[] }) {
  const url = new URL(req.url);
  const [a, b, c] = params.path;
  const m = req.method;
  const ip = clientIp(req);

  // Rate limiting
  const bucket = a === "auth" ? "auth" : a === "datasets" && m === "POST" ? "upload" : a === "advisor" ? "advisor" : "api";
  const maxReq = bucket === "auth" ? 30 : bucket === "upload" ? 20 : bucket === "advisor" ? 60 : undefined;
  const rl = checkRateLimit(`${ip}|${bucket}`, maxReq);
  if (!rl.allowed) {
    return fail(429, "rate_limit_exceeded", `Rate limit exceeded. Retry in ${rl.retryAfterSec}s.`, {
      "Retry-After": String(rl.retryAfterSec),
      "X-RateLimit-Limit": String(rl.limit),
      "X-RateLimit-Remaining": "0",
    });
  }

  // Health (public)
  if (a === "health" && m === "GET") {
    const store = await getStore();
    const health = await store.healthCheck();
    const llm = getLlmConfig();
    return json(
      {
        ok: health.ok,
        service: "logpulse-ai",
        apiVersion: "v1",
        engine: "logpulse-engine/2.0.0",
        storageMode: health.mode,
        authMode: isDemoAuthEnabled() ? "demo-rbac" : "enforced-rbac",
        oidcEnabled: getOidcConfig().enabled,
        mode: llm.enabled ? `llm_assisted (${llm.provider}:${llm.model})` : "deterministic (no external LLM required)",
      },
      health.ok ? 200 : 503,
    );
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
      return json({
        authenticated: true,
        user: auth.user,
        org,
        role: auth.role,
        demoAuthEnabled: isDemoAuthEnabled(),
        oidcEnabled: oidc.enabled,
      });
    }

    if (b === "login" && m === "POST") {
      const body = await req.json().catch(() => null);
      if (!body || typeof body.email !== "string" || typeof body.password !== "string") {
        return fail(400, "invalid_body", "email and password are required");
      }
      const user = await authenticateCredentials(body.email, body.password);
      if (!user) {
        await audit(null, req, "auth.login", "user", body.email, "denied");
        return fail(401, "invalid_credentials", "Invalid email or password");
      }
      const issued = await issueSession(store, user, req);
      const { passwordHash: _ph, ...safeUser } = user;
      void _ph;
      await audit({ user: safeUser, session: issued.session, orgId: user.orgId, role: user.role }, req, "auth.login", "session", issued.session.id, "success");
      return json(
        { authenticated: true, user: safeUser, token: issued.rawToken },
        200,
        { "Set-Cookie": sessionCookieHeader(issued.cookieValue, req) },
      );
    }

    if (b === "demo-login" && m === "POST") {
      if (!isDemoAuthEnabled()) return fail(403, "demo_auth_disabled", "Demo login is disabled when LOGPULSE_AUTH_MODE=enforced");
      const body = await req.json().catch(() => null);
      const roleReq = String(body?.role ?? "admin");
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
      const issued = await issueSession(store, user, req);
      const { passwordHash: _ph, ...safeUser } = user;
      void _ph;
      await audit({ user: safeUser, session: issued.session, orgId: user.orgId, role: user.role }, req, "auth.demo_login", "session", issued.session.id, "success", { role: roleReq });
      return json(
        { authenticated: true, user: safeUser, token: issued.rawToken },
        200,
        { "Set-Cookie": sessionCookieHeader(issued.cookieValue, req) },
      );
    }

    if (b === "logout" && m === "POST") {
      const auth = await authenticateRequest(req);
      if (auth) {
        await store.deleteSession(auth.session.id);
        await audit(auth, req, "auth.logout", "session", auth.session.id, "success");
      }
      return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookieHeader() });
    }

    if (b === "oidc" && c === "start" && m === "GET") {
      if (!oidc.enabled) return fail(501, "oidc_not_configured", "OIDC is not configured on this server.");
      const disc = await fetch(`${oidc.issuer}/.well-known/openid-configuration`).then((r) => r.json()) as { authorization_endpoint?: string };
      if (!disc.authorization_endpoint) return fail(502, "oidc_discovery_failed", "OIDC discovery missing authorization_endpoint");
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
      const txCookie = `${OIDC_COOKIE}=${sealOidcTx({ state: pkce.state, verifier: pkce.verifier, nonce: pkce.nonce })}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`;
      return new Response(null, { status: 302, headers: { Location: target.toString(), "Set-Cookie": txCookie } });
    }

    if (b === "oidc" && c === "callback" && m === "GET") {
      if (!oidc.enabled) return fail(501, "oidc_not_configured", "OIDC is not configured on this server.");
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const rawTx = req.cookies.get(OIDC_COOKIE)?.value;
      const tx = rawTx ? unsealOidcTx(rawTx) : null;
      if (!code || !state || !tx || tx.state !== state) return fail(400, "invalid_oidc_state", "Invalid or expired OIDC state");
      const disc = await fetch(`${oidc.issuer}/.well-known/openid-configuration`).then((r) => r.json()) as { token_endpoint?: string; userinfo_endpoint?: string };
      if (!disc.token_endpoint) return fail(502, "oidc_discovery_failed", "OIDC discovery missing token_endpoint");
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: oidc.redirectUri,
        client_id: oidc.clientId,
        code_verifier: tx.verifier,
      });
      if (oidc.clientSecret) form.set("client_secret", oidc.clientSecret);
      const tokRes = await fetch(disc.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString() });
      const tok = (await tokRes.json()) as { access_token?: string; id_token?: string };
      if (!tokRes.ok || !tok.id_token) return fail(401, "oidc_exchange_failed", "OIDC token exchange failed");
      const payloadPart = tok.id_token.split(".")[1];
      if (!payloadPart) return fail(401, "invalid_id_token", "Malformed OIDC id_token");
      const claims = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as { sub?: string; email?: string; name?: string; nonce?: string };
      if (claims.nonce && claims.nonce !== tx.nonce) return fail(401, "invalid_oidc_nonce", "OIDC nonce mismatch");
      const sub = claims.sub ?? claims.email;
      const email = claims.email;
      if (!sub || !email) return fail(401, "missing_oidc_claims", "OIDC token missing sub or email");
      let user = (await store.getUserByOidcSub(sub)) ?? (await store.getUserByEmail(email));
      const defOrg = process.env.OIDC_DEFAULT_ORG || "org-default";
      const defRole = (process.env.OIDC_DEFAULT_ROLE as UserRole) || "analyst";
      if (!user) {
        user = await store.upsertUser({
          id: `usr_${crypto.randomUUID().slice(0, 12)}`,
          orgId: defOrg,
          email,
          name: claims.name || email,
          role: defRole,
          passwordHash: null,
          oidcSub: sub,
          active: true,
        });
      }
      const issued = await issueSession(store, user, req);
      return new Response(null, {
        status: 302,
        headers: {
          Location: "/",
          "Set-Cookie": sessionCookieHeader(issued.cookieValue, req),
        },
      });
    }

    if (b === "users") {
      const auth = requirePerm(await authenticateRequest(req), "users:manage");
      if (!c && m === "GET") {
        const list = (await store.listUsers(auth.orgId)).map(({ passwordHash: _ph, ...u }) => {
          void _ph;
          return u;
        });
        return json({ items: list, orgId: auth.orgId });
      }
      if (c && m === "PATCH") {
        const body = await req.json().catch(() => null);
        const role = body?.role as UserRole | undefined;
        if (!role || !["admin", "sre", "analyst", "viewer"].includes(role)) {
          return fail(400, "invalid_role", "role must be admin|sre|analyst|viewer");
        }
        const updated = await store.updateUserRole(c, auth.orgId, role, typeof body?.active === "boolean" ? body.active : undefined);
        if (!updated) return fail(404, "user_not_found", "User not found in your organization");
        await audit(auth, req, "users.update_role", "user", c, "success", { role, active: updated.active });
        const { passwordHash: _ph, ...safe } = updated;
        void _ph;
        return json({ user: safe });
      }
    }
  }

  // All remaining routes require an authenticated session
  const auth = requireAuth(await authenticateRequest(req));
  const orgId = auth.orgId;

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
      const raw = await req.text();
      if (raw.length > LIMITS.maxBytes * 1.4) return fail(413, "payload_too_large", `Upload exceeds ${LIMITS.maxBytes / 1048576} MB limit`);
      let body: { name?: string; filename?: string; content?: string; mapping?: Mapping; retentionDays?: number };
      try {
        body = JSON.parse(raw);
      } catch {
        return fail(400, "invalid_json", "Request body must be JSON {name, filename, content, mapping?}");
      }
      if (typeof body.content !== "string" || typeof body.filename !== "string") return fail(400, "invalid_body", "filename and content (string) are required");
      const filename = body.filename.split(/[\\/]/).pop()!.slice(0, 120);
      if (!/\.(log|txt|csv|tsv|json|jsonl|ndjson|out)$/i.test(filename)) return fail(415, "unsupported_type", "Supported file types: .log .txt .csv .tsv .json .jsonl .ndjson .out");
      if (body.content.length > LIMITS.maxBytes) return fail(413, "file_too_large", `File exceeds ${LIMITS.maxBytes / 1048576} MB limit`);
      if (url.searchParams.get("preview") === "1") return json(previewText(body.content, filename));
      const out = await app.createUpload(orgId, { name: String(body.name ?? filename), filename, content: body.content, mapping: body.mapping, retentionDays: body.retentionDays }, config, auth.user.id);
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
    const { res, ctx, datasetId } = await load(url, orgId);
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
        const body = await req.json().catch(() => null);
        const recId = String(body?.recommendationId ?? "");
        const rec = res.recommendations.find((r) => r.id === recId && r.incidentId === b);
        if (!rec) return fail(404, "recommendation_not_found", "Recommendation not found");
        const updatedWf = await app.patchWorkflow(orgId, datasetId, b, { approveRec: { id: recId, status: "simulated", comment: String(body?.comment ?? "Advisory dry-run simulated; production infrastructure untouched.") } }, { id: auth.user.id, email: auth.user.email, role: auth.role });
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
        const body = await req.json().catch(() => null);
        if (!body || typeof body !== "object") return fail(400, "invalid_body", "JSON body required");
        const needsSre = body.approveRec || (body.status && ["mitigated", "resolved", "dismissed"].includes(body.status)) || body.owner !== undefined;
        requirePerm(auth, needsSre ? "incidents:workflow" : "incidents:investigate");
        if (body.approveRec) requirePerm(auth, "recommendations:approve");
        const workflow = await app.patchWorkflow(orgId, datasetId, b, body, { id: auth.user.id, email: auth.user.email, role: auth.role });
        await audit(auth, req, "incident.workflow_update", "incident", b, "success", { status: body.status, approveRec: body.approveRec });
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
    const body = await req.json().catch(() => null);
    if (!body || typeof body.question !== "string" || !body.question.trim()) return fail(400, "invalid_body", "question (string) is required");
    const { res, config } = await load(url, orgId);
    const evaluation = await app.getEvaluation(orgId, config);
    const ans = await answerQuestionAsync(body.question, res, {
      incidentId: body.incidentId,
      service: body.service,
      evaluation,
      history: Array.isArray(body.history) ? body.history.slice(-6) : undefined,
      allowLlm: body.allowLlm !== false,
    });
    const llmCfg = getLlmConfig();
    await audit(auth, req, "advisor.query", "advisor", body.incidentId ?? null, "success", { intent: ans.intent, mode: ans.mode, injectionFlagged: !!ans.promptInjectionFlagged });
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
      const body = await req.json().catch(() => null);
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
      const body = await req.json().catch(() => null);
      if (!body) return fail(400, "invalid_body", "JSON body required");
      await app.addFeedback(orgId, { datasetId: String(body.datasetId ?? ""), targetType: String(body.targetType ?? ""), targetId: String(body.targetId ?? ""), label: String(body.label ?? ""), comment: body.comment }, auth.user.id);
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
    const hdr = (name: string, ct: string) => ({ "Content-Type": `${ct}; charset=utf-8`, "Content-Disposition": `attachment; filename="${name}"` });
    await audit(auth, req, "export.download", "export", type, "success", { format: url.searchParams.get("format") ?? "default" });
    if (type === "evaluation") {
      const r = await app.getEvaluation(orgId, await app.getConfig(orgId));
      if (!r) return fail(404, "not_evaluated", "No evaluation results yet");
      if (url.searchParams.get("format") === "json") return new Response(JSON.stringify(r, null, 2), { headers: hdr("evaluation.json", "application/json") });
      return new Response(toCsv(r.scenarios.map((s) => ({ scenario: s.scenarioId, has_incident: s.hasIncident, warning_lead_min: s.logpulse.leadMin, anomaly_lead_min: s.detectionLeadMin, static_lead_min: s.staticBaseline.leadMin, root_top1: s.rootTop1AtOnset, root_top3: s.rootTop3AtOnset, lp_fp_steps: s.logpulse.falseAlertSteps, static_fp_steps: s.staticBaseline.falseAlertSteps }))), { headers: hdr("evaluation.csv", "text/csv") });
    }
    const { res, ctx, datasetId } = await load(url, orgId);
    if (type === "anomalies") return new Response(anomaliesCsv(res), { headers: hdr("anomalies.csv", "text/csv") });
    if (type === "predictions") return url.searchParams.get("format") === "json" ? new Response(JSON.stringify(res.predictions, null, 2), { headers: hdr("predictions.json", "application/json") }) : new Response(predictionsCsv(res), { headers: hdr("predictions.csv", "text/csv") });
    if (type === "recommendations") return new Response(JSON.stringify(res.recommendations, null, 2), { headers: hdr("recommendations.json", "application/json") });
    if (type === "incident") {
      const inc = res.incidents.find((i) => i.id === url.searchParams.get("id"));
      if (!inc) return fail(404, "incident_not_found", "Incident not found");
      const wf = (await app.getWorkflow(orgId, datasetId))[inc.id];
      if (url.searchParams.get("format") === "json") {
        return new Response(JSON.stringify({ incident: inc, workflow: wf ?? null, recommendations: res.recommendations.filter((r) => r.incidentId === inc.id) }, null, 2), { headers: hdr(`${inc.id}.json`, "application/json") });
      }
      return new Response(incidentMarkdown(res, inc, wf), { headers: hdr(`${inc.id}.md`, "text/markdown") });
    }
    if (type === "logs") {
      const evs = ctx.input.events.filter((e) => e.timestamp <= res.asOfMs).slice(0, 50000);
      if (url.searchParams.get("format") === "json") return new Response(JSON.stringify(evs), { headers: hdr("normalized-logs.json", "application/json") });
      return new Response(toCsv(evs.map((e) => ({ event_id: e.event_id, timestamp: new Date(e.timestamp).toISOString(), service_name: e.service_name, severity: e.severity, event_type: e.event_type, message: e.message, template_id: e.template_id, trace_id: e.trace_id, span_id: e.span_id, host: e.host, duration_ms: e.duration_ms, status_code: e.status_code, error_code: e.error_code, cpu_usage: e.cpu_usage, memory_usage: e.memory_usage, error_rate: e.error_rate, response_time: e.response_time }))), { headers: hdr("normalized-logs.csv", "text/csv") });
    }
    return fail(400, "unknown_export", "type must be incident|anomalies|predictions|recommendations|evaluation|logs");
  }

  return fail(404, "not_found", `No route for ${m} /api/v1/${params.path.join("/")}`);
}

export async function route(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  try {
    return await handle(req, await ctx.params);
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message);
    if (e instanceof IngestError) return fail(e.status, "ingest_error", e.message);
    console.error("[api/v1]", e);
    return fail(500, "internal_error", "Internal error");
  }
}
