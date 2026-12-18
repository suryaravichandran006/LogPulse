/**
 * Enterprise Authentication, RBAC, Session Management, CSRF Protection & OIDC/SSO.
 */
import crypto from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { NextRequest } from "next/server";
import { DEMO_USERS, getStore, verifyPassword } from "@/db/provider";
import type { PersistenceStore, SessionRecord, UserRecord, UserRole } from "@/db/store";

export type Permission =
  | "read"
  | "advisor:query"
  | "feedback:write"
  | "incidents:investigate"
  | "incidents:workflow"
  | "recommendations:approve"
  | "datasets:upload"
  | "datasets:delete"
  | "analysis:run"
  | "evaluation:run"
  | "settings:write"
  | "audit:read"
  | "users:manage"
  | "metrics:read"
  | "retention:purge"
  | "demo:reset";

const ROLE_PERMISSIONS: Record<UserRole, Set<Permission>> = {
  viewer: new Set(["read"]),
  analyst: new Set([
    "read",
    "advisor:query",
    "feedback:write",
    "incidents:investigate",
    "datasets:upload",
    "analysis:run",
    "evaluation:run",
  ]),
  sre: new Set([
    "read",
    "advisor:query",
    "feedback:write",
    "incidents:investigate",
    "incidents:workflow",
    "recommendations:approve",
    "datasets:upload",
    "datasets:delete",
    "analysis:run",
    "evaluation:run",
    "demo:reset",
  ]),
  admin: new Set([
    "read",
    "advisor:query",
    "feedback:write",
    "incidents:investigate",
    "incidents:workflow",
    "recommendations:approve",
    "datasets:upload",
    "datasets:delete",
    "analysis:run",
    "evaluation:run",
    "settings:write",
    "audit:read",
    "users:manage",
    "metrics:read",
    "retention:purge",
    "demo:reset",
  ]),
};

export function hasPermission(role: UserRole, perm: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.has(perm) ?? false;
}

export const SESSION_COOKIE = "lp_session";
export const CSRF_COOKIE = "lp_csrf";
export const OIDC_COOKIE = "lp_oidc_tx";

const SESSION_TTL_MS = Math.min(168, Math.max(1, Number(process.env.LOGPULSE_SESSION_TTL_HOURS ?? 12))) * 3600 * 1000;
const SESSION_IDLE_MS = Math.min(1440, Math.max(5, Number(process.env.LOGPULSE_SESSION_IDLE_MINUTES ?? 120))) * 60 * 1000;

const WEAK_SECRETS = new Set([
  "change-this-in-production-to-a-32-byte-secret",
  "changeme",
  "secret",
  "dev-secret",
  "logpulse-secret",
  "your-session-secret-here",
]);

const g = globalThis as typeof globalThis & {
  __lpDevSecret?: string;
  __lpWarnedSecret?: boolean;
  __lpJwksCache?: Map<string, ReturnType<typeof createRemoteJWKSet>>;
};

export function isStrongSecret(secret: string | undefined): boolean {
  if (!secret) return false;
  const s = secret.trim();
  if (s.length < 32) return false;
  if (WEAK_SECRETS.has(s.toLowerCase())) return false;
  if (new Set(s).size < 10) return false;
  return true;
}

export function sessionSecret(): string {
  const env = process.env.LOGPULSE_SESSION_SECRET?.trim();
  if (isStrongSecret(env)) return env!;
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "LOGPULSE_SESSION_SECRET must be set to a cryptographically strong secret (>= 32 high-entropy characters) in production.",
    );
  }
  if (!g.__lpDevSecret) {
    g.__lpDevSecret = crypto.randomBytes(32).toString("hex");
    if (!g.__lpWarnedSecret && process.env.NODE_ENV !== "test") {
      g.__lpWarnedSecret = true;
      console.warn("[auth] LOGPULSE_SESSION_SECRET is missing or weak; using ephemeral per-process dev secret.");
    }
  }
  return g.__lpDevSecret;
}

const demoUserIds = new Set(DEMO_USERS.map(({ id }) => id));

export function isDemoAuthEnabled(): boolean {
  if (process.env.NODE_ENV === "production") return false;
  return (process.env.LOGPULSE_AUTH_MODE ?? "demo").toLowerCase() === "demo";
}

function hashToken(raw: string): string {
  return crypto.createHmac("sha256", sessionSecret()).update(raw).digest("hex");
}

function signCookieValue(sessionId: string, token: string): string {
  const payload = `${sessionId}.${token}`;
  const sig = crypto.createHmac("sha256", sessionSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function parseCookieValue(val: string): { sessionId: string; token: string } | null {
  const parts = val.split(".");
  if (parts.length !== 3) return null;
  const [sessionId, token, sig] = parts;
  if (!sessionId || !token || !sig) return null;
  const expected = crypto.createHmac("sha256", sessionSecret()).update(`${sessionId}.${token}`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { sessionId, token };
}

export function csrfTokenForSession(sessionId: string): string {
  return crypto.createHmac("sha256", sessionSecret()).update(`csrf:${sessionId}`).digest("base64url");
}

export function isSecureRequest(req: NextRequest): boolean {
  return (
    req.url.startsWith("https://") ||
    req.headers.get("x-forwarded-proto") === "https" ||
    process.env.LOGPULSE_COOKIE_SECURE === "true"
  );
}

export interface AuthContext {
  user: Omit<UserRecord, "passwordHash">;
  session: SessionRecord;
  orgId: string;
  role: UserRole;
  authMethod: "bearer" | "cookie";
  rawToken?: string;
}

export function clientIp(req: NextRequest): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "127.0.0.1";
}

export async function issueSession(
  store: PersistenceStore,
  user: UserRecord,
  req: NextRequest,
): Promise<{ cookieValue: string; csrfToken: string; rawToken: string; session: SessionRecord }> {
  const rawToken = crypto.randomBytes(32).toString("base64url");
  const id = `ses_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const session = await store.createSession({
    id,
    userId: user.id,
    orgId: user.orgId,
    role: user.role,
    tokenHash: hashToken(rawToken),
    expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
    ip: clientIp(req),
    userAgent: (req.headers.get("user-agent") ?? "").slice(0, 200) || null,
  });
  return {
    cookieValue: signCookieValue(id, rawToken),
    csrfToken: csrfTokenForSession(id),
    rawToken: `${id}.${rawToken}`,
    session,
  };
}

export function sessionCookieHeaders(cookieValue: string, csrfToken: string, req: NextRequest): string[] {
  const secure = isSecureRequest(req) ? "; Secure" : "";
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return [
    `${SESSION_COOKIE}=${cookieValue}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`,
    `${CSRF_COOKIE}=${csrfToken}; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`,
  ];
}

export function clearSessionCookieHeaders(req?: NextRequest): string[] {
  const secure = req && isSecureRequest(req) ? "; Secure" : "";
  return [
    `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`,
    `${CSRF_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0${secure}`,
  ];
}

export async function authenticateRequest(req: NextRequest): Promise<AuthContext | null> {
  const store = await getStore();
  let token: string | null = null;
  let authMethod: "bearer" | "cookie" = "cookie";

  const authHdr = req.headers.get("authorization");
  if (authHdr && /^Bearer\s+/i.test(authHdr)) {
    const bearer = authHdr.replace(/^Bearer\s+/i, "").trim();
    const parts = bearer.split(".");
    if (parts.length === 2) {
      token = parts[1];
      authMethod = "bearer";
    } else if (parts.length === 3) {
      const parsed = parseCookieValue(bearer);
      if (parsed) {
        token = parsed.token;
        authMethod = "bearer";
      }
    }
  }

  if (!token) {
    const cookieVal = req.cookies.get(SESSION_COOKIE)?.value;
    if (cookieVal) {
      const parsed = parseCookieValue(cookieVal);
      if (parsed) {
        token = parsed.token;
        authMethod = "cookie";
      }
    }
  }

  if (!token) return null;
  const sess = await store.getSessionByTokenHash(hashToken(token));
  if (!sess) return null;

  const now = Date.now();
  const absExpired = Date.parse(sess.expiresAt) <= now;
  const idleExpired = Date.parse(sess.lastSeenAt) + SESSION_IDLE_MS <= now;
  if (absExpired || idleExpired) {
    await store.deleteSession(sess.id);
    return null;
  }

  const user = await store.getUserById(sess.userId);
  if (!user || !user.active || (!isDemoAuthEnabled() && demoUserIds.has(user.id))) {
    await store.deleteSession(sess.id);
    return null;
  }

  if (now - Date.parse(sess.lastSeenAt) >= 60_000) {
    store.touchSession(sess.id).catch(() => {});
  }
  if (Math.random() < 0.02) {
    store.deleteExpiredSessions().catch(() => {});
  }

  const { passwordHash: _ph, ...safeUser } = user;
  void _ph;
  return { user: safeUser, session: sess, orgId: user.orgId, role: user.role, authMethod };
}

export async function authenticateCredentials(email: string, password: string): Promise<UserRecord | null> {
  const store = await getStore();
  const user = await store.getUserByEmail(email.trim());
  if (user && demoUserIds.has(user.id)) return null;
  if (!user || !user.active || !verifyPassword(password, user.passwordHash)) return null;
  return user;
}

export function verifyOriginAndCsrf(req: NextRequest, auth: AuthContext | null): { ok: boolean; reason?: string } {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return { ok: true };

  // 1. Fetch Metadata cross-site check
  const secFetchSite = req.headers.get("sec-fetch-site");
  if (secFetchSite === "cross-site") {
    return { ok: false, reason: "Cross-site state-changing request rejected." };
  }

  // 2. Origin / Referer check against trusted origins or same host
  const trusted = new Set(
    (process.env.LOGPULSE_TRUSTED_ORIGINS ?? "http://localhost:3000,http://127.0.0.1:3000")
      .split(",")
      .map((s) => s.trim().replace(/\/$/, ""))
      .filter(Boolean),
  );
  try {
    const reqUrl = new URL(req.url);
    trusted.add(reqUrl.origin);
    const hostHdr = req.headers.get("host");
    if (hostHdr) {
      const proto = req.headers.get("x-forwarded-proto") || reqUrl.protocol.replace(":", "");
      trusted.add(`${proto}://${hostHdr}`);
    }
  } catch {
    /* ignore malformed req.url */
  }

  const origin = req.headers.get("origin");
  if (origin && origin !== "null" && !trusted.has(origin.replace(/\/$/, ""))) {
    return { ok: false, reason: "Untrusted request Origin." };
  }
  if (!origin) {
    const referer = req.headers.get("referer");
    if (referer) {
      try {
        const refOrigin = new URL(referer).origin;
        if (!trusted.has(refOrigin)) return { ok: false, reason: "Untrusted request Referer." };
      } catch {
        return { ok: false, reason: "Invalid request Referer." };
      }
    }
  }

  // 3. Double-submit HMAC-bound CSRF token required for cookie-authenticated sessions
  if (auth && auth.authMethod === "cookie") {
    const cookieCsrf = req.cookies.get(CSRF_COOKIE)?.value ?? "";
    const hdrCsrf = req.headers.get("x-csrf-token") ?? "";
    if (!cookieCsrf || !hdrCsrf) {
      return { ok: false, reason: "Missing CSRF token for cookie-authenticated request." };
    }
    const expected = csrfTokenForSession(auth.session.id);
    const a = Buffer.from(cookieCsrf);
    const b = Buffer.from(hdrCsrf);
    const c = Buffer.from(expected);
    if (a.length !== b.length || a.length !== c.length || !crypto.timingSafeEqual(a, b) || !crypto.timingSafeEqual(a, c)) {
      return { ok: false, reason: "Invalid CSRF token." };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------- OIDC / SSO (verified via jose)

export interface OidcConfig {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface OidcDiscoveryDoc {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

export function getOidcConfig(): OidcConfig {
  const issuer = (process.env.OIDC_ISSUER_URL ?? "").trim().replace(/\/$/, "");
  const clientId = (process.env.OIDC_CLIENT_ID ?? "").trim();
  const clientSecret = (process.env.OIDC_CLIENT_SECRET ?? "").trim();
  const redirectUri = (process.env.OIDC_REDIRECT_URI ?? "http://localhost:3000/api/v1/auth/oidc/callback").trim();
  return {
    enabled: Boolean(issuer && clientId),
    issuer,
    clientId,
    clientSecret,
    redirectUri,
  };
}

export async function fetchOidcDiscovery(issuer: string): Promise<OidcDiscoveryDoc> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5000);
  try {
    const res = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: ac.signal });
    if (!res.ok) throw new Error(`OIDC discovery HTTP ${res.status}`);
    const doc = (await res.json()) as Partial<OidcDiscoveryDoc>;
    const norm = (s: string | undefined) => (s ?? "").trim().replace(/\/$/, "");
    if (!doc.issuer || norm(doc.issuer) !== norm(issuer)) {
      throw new Error("OIDC discovery issuer mismatch");
    }
    if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
      throw new Error("OIDC discovery missing required endpoints (authorization_endpoint, token_endpoint, jwks_uri)");
    }
    return {
      issuer: doc.issuer,
      authorization_endpoint: doc.authorization_endpoint,
      token_endpoint: doc.token_endpoint,
      jwks_uri: doc.jwks_uri,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyOidcIdToken(
  idToken: string,
  disc: OidcDiscoveryDoc,
  clientId: string,
  expectedNonce: string,
): Promise<{ sub: string; email: string; name: string; emailVerified: boolean }> {
  const cache = (g.__lpJwksCache ??= new Map());
  let jwks = cache.get(disc.jwks_uri);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(disc.jwks_uri));
    cache.set(disc.jwks_uri, jwks);
    if (cache.size > 16) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
  }

  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: disc.issuer,
    audience: clientId,
    clockTolerance: 30,
  });

  if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId) {
    throw new Error("OIDC id_token azp claim mismatch for multi-audience token");
  }
  if (typeof payload.nonce !== "string" || !payload.nonce) {
    throw new Error("OIDC id_token missing required nonce claim");
  }
  const a = Buffer.from(payload.nonce);
  const b = Buffer.from(expectedNonce);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error("OIDC id_token nonce mismatch");
  }
  if (typeof payload.sub !== "string" || !payload.sub.trim()) {
    throw new Error("OIDC id_token missing required sub claim");
  }
  if (typeof payload.email !== "string" || !payload.email.trim()) {
    throw new Error("OIDC id_token missing required email claim");
  }
  if (payload.email_verified !== true) {
    throw new Error("OIDC id_token email_verified must be true");
  }

  return {
    sub: payload.sub.trim(),
    email: payload.email.trim().toLowerCase(),
    name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim().slice(0, 120) : payload.email.trim(),
    emailVerified: true,
  };
}

export function resetOidcJwksCacheForTests() {
  g.__lpJwksCache?.clear();
}

export function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(16).toString("base64url");
  const nonce = crypto.randomBytes(16).toString("base64url");
  return { verifier, challenge, state, nonce };
}

export function sealOidcTx(tx: { state: string; verifier: string; nonce: string }): string {
  const json = Buffer.from(JSON.stringify({ ...tx, exp: Date.now() + 600_000 }), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", sessionSecret()).update(json).digest("base64url");
  return `${json}.${sig}`;
}

export function unsealOidcTx(raw: string): { state: string; verifier: string; nonce: string } | null {
  const [json, sig] = raw.split(".");
  if (!json || !sig) return null;
  const expected = crypto.createHmac("sha256", sessionSecret()).update(json).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(json, "base64url").toString("utf8")) as { state: string; verifier: string; nonce: string; exp: number };
    if (Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}
