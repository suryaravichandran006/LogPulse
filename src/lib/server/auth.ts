/**
 * Enterprise Authentication, RBAC, Session Management & Optional OIDC/SSO.
 */
import crypto from "node:crypto";
import type { NextRequest } from "next/server";
import { getStore, verifyPassword } from "@/db/provider";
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
    "retention:purge",
    "demo:reset",
  ]),
};

export function hasPermission(role: UserRole, perm: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.has(perm) ?? false;
}

export const SESSION_COOKIE = "lp_session";
export const OIDC_COOKIE = "lp_oidc_tx";
const SESSION_TTL_MS = 12 * 3600 * 1000;

const g = globalThis as typeof globalThis & { __lpDevSecret?: string };
function sessionSecret(): string {
  const env = process.env.LOGPULSE_SESSION_SECRET?.trim();
  if (env && env.length >= 16) return env;
  if (!g.__lpDevSecret) {
    g.__lpDevSecret = crypto.randomBytes(32).toString("hex");
  }
  return g.__lpDevSecret;
}

export function isDemoAuthEnabled(): boolean {
  return (process.env.LOGPULSE_AUTH_MODE ?? "demo").toLowerCase() !== "enforced";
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
  const expected = crypto.createHmac("sha256", sessionSecret()).update(`${sessionId}.${token}`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { sessionId, token };
}

export interface AuthContext {
  user: Omit<UserRecord, "passwordHash">;
  session: SessionRecord;
  orgId: string;
  role: UserRole;
  rawToken?: string;
}

export function clientIp(req: NextRequest): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "127.0.0.1";
}

export async function issueSession(
  store: PersistenceStore,
  user: UserRecord,
  req: NextRequest,
): Promise<{ cookieValue: string; rawToken: string; session: SessionRecord }> {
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
  return { cookieValue: signCookieValue(id, rawToken), rawToken: `${id}.${rawToken}`, session };
}

export function sessionCookieHeader(cookieValue: string, req: NextRequest): string {
  const isHttps = req.url.startsWith("https://") || req.headers.get("x-forwarded-proto") === "https";
  return `${SESSION_COOKIE}=${cookieValue}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${isHttps ? "; Secure" : ""}`;
}

export function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export async function authenticateRequest(req: NextRequest): Promise<AuthContext | null> {
  const store = await getStore();
  let token: string | null = null;

  const authHdr = req.headers.get("authorization");
  if (authHdr && /^Bearer\s+/i.test(authHdr)) {
    const bearer = authHdr.replace(/^Bearer\s+/i, "").trim();
    const parts = bearer.split(".");
    if (parts.length === 2) token = parts[1];
    else if (parts.length === 3) {
      const parsed = parseCookieValue(bearer);
      if (parsed) token = parsed.token;
    }
  }

  if (!token) {
    const cookieVal = req.cookies.get(SESSION_COOKIE)?.value;
    if (cookieVal) {
      const parsed = parseCookieValue(cookieVal);
      if (parsed) token = parsed.token;
    }
  }

  if (!token) return null;
  const sess = await store.getSessionByTokenHash(hashToken(token));
  if (!sess) return null;
  if (Date.parse(sess.expiresAt) <= Date.now()) {
    await store.deleteSession(sess.id);
    return null;
  }
  const user = await store.getUserById(sess.userId);
  if (!user || !user.active) return null;
  const { passwordHash: _ph, ...safeUser } = user;
  void _ph;
  return { user: safeUser, session: sess, orgId: user.orgId, role: user.role };
}

export async function authenticateCredentials(email: string, password: string): Promise<UserRecord | null> {
  const store = await getStore();
  const user = await store.getUserByEmail(email.trim());
  if (!user || !user.active || !verifyPassword(password, user.passwordHash)) return null;
  return user;
}

// ---------------------------------------------------------------- OIDC / SSO

export interface OidcConfig {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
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
