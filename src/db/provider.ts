import crypto from "node:crypto";
import { closeDbPool, getDb, getPool } from "./index";
import { LocalJsonStore } from "./local-store";
import { ensurePostgresSchema } from "./migrate";
import { PostgresStore } from "./pg-store";
import type { PersistenceStore, UserRole } from "./store";

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const key = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${key}`;
}

export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const target = Buffer.from(hex, "hex");
  if (derived.length !== target.length) return false;
  return crypto.timingSafeEqual(derived, target);
}

const g = globalThis as typeof globalThis & {
  __lpStorePromise?: Promise<PersistenceStore>;
  __lpSeeded?: boolean;
};

export const DEMO_USERS: { id: string; orgId: string; email: string; name: string; role: UserRole; password: string }[] = [
  { id: "usr-admin", orgId: "org-default", email: "admin@logpulse.local", name: "Alex Rivera (Admin)", role: "admin", password: "LogPulse!Admin2026" },
  { id: "usr-sre", orgId: "org-default", email: "sre@logpulse.local", name: "Priya Nair (SRE)", role: "sre", password: "LogPulse!Sre2026" },
  { id: "usr-analyst", orgId: "org-default", email: "analyst@logpulse.local", name: "Marcus Chen (Analyst)", role: "analyst", password: "LogPulse!Analyst2026" },
  { id: "usr-viewer", orgId: "org-default", email: "viewer@logpulse.local", name: "Jordan Lee (Viewer)", role: "viewer", password: "LogPulse!Viewer2026" },
  { id: "usr-sandbox-admin", orgId: "org-sandbox", email: "sandbox@logpulse.local", name: "Sandbox Org Admin", role: "admin", password: "LogPulse!Sandbox2026" },
];

export function isDemoSeedingAllowed(): boolean {
  if (process.env.NODE_ENV === "production") return false;
  return (process.env.LOGPULSE_AUTH_MODE ?? "demo").toLowerCase() === "demo";
}

async function seedIfEmpty(store: PersistenceStore) {
  if (g.__lpSeeded) return;
  const orgs = await store.listOrganizations();
  if (!orgs.some((o) => o.id === "org-default")) {
    await store.upsertOrganization({ id: "org-default", name: "Default Enterprise Org", slug: "default", retentionDays: 30 });
  }

  const allowDemoSeed = isDemoSeedingAllowed();
  if (allowDemoSeed && !orgs.some((o) => o.id === "org-sandbox")) {
    await store.upsertOrganization({ id: "org-sandbox", name: "Isolated Sandbox Org", slug: "sandbox", retentionDays: 14 });
  }

  const existingUsers = await store.listUsers();
  if (existingUsers.length === 0) {
    if (allowDemoSeed) {
      for (const u of DEMO_USERS) {
        await store.upsertUser({
          id: u.id,
          orgId: u.orgId,
          email: u.email,
          name: u.name,
          role: u.role,
          passwordHash: hashPassword(u.password),
          oidcSub: null,
          active: true,
        });
      }
    } else {
      const bootEmail = process.env.LOGPULSE_BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
      const bootPass = process.env.LOGPULSE_BOOTSTRAP_ADMIN_PASSWORD ?? "";
      if (bootEmail && bootPass.length >= 12) {
        await store.upsertUser({
          id: `usr-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
          orgId: "org-default",
          email: bootEmail,
          name: "Organization Admin",
          role: "admin",
          passwordHash: hashPassword(bootPass),
          oidcSub: null,
          active: true,
        });
      }
    }
  }
  g.__lpSeeded = true;
}

async function initStore(): Promise<PersistenceStore> {
  const isProd = process.env.NODE_ENV === "production";
  const defaultMode = isProd ? "postgres" : "auto";
  const mode = (process.env.LOGPULSE_STORAGE_MODE ?? defaultMode).toLowerCase();
  const autoInit = process.env.LOGPULSE_AUTO_INIT_DB !== "false";

  if (isProd && mode === "auto") {
    throw new Error(
      "LOGPULSE_STORAGE_MODE=auto is disallowed in production to prevent silent local storage fallback. Set LOGPULSE_STORAGE_MODE=postgres (recommended) or explicitly LOGPULSE_STORAGE_MODE=local.",
    );
  }

  if (mode !== "local") {
    const pool = getPool();
    const db = getDb();
    if (pool && db) {
      try {
        await pool.query("SELECT 1");
        if (autoInit) await ensurePostgresSchema(pool);
        const pg = new PostgresStore(pool, db);
        await seedIfEmpty(pg);
        return pg;
      } catch (e) {
        if (mode === "postgres" || isProd) {
          throw new Error(`PostgreSQL connection failed with LOGPULSE_STORAGE_MODE=${mode}: ${(e as Error).message}`);
        }
        console.warn("[db] PostgreSQL unreachable in dev auto mode; falling back to standalone local store:", (e as Error).message);
      }
    } else if (mode === "postgres" || isProd) {
      throw new Error(`DATABASE_URL is required when LOGPULSE_STORAGE_MODE=${mode}`);
    }
  }

  if (isProd) {
    console.warn("[db] Running in production with explicit LOGPULSE_STORAGE_MODE=local (single-node local JSON persistence).");
  }
  const local = new LocalJsonStore();
  await seedIfEmpty(local);
  return local;
}

export async function getStore(): Promise<PersistenceStore> {
  if (!g.__lpStorePromise) {
    g.__lpStorePromise = initStore().catch((err) => {
      g.__lpStorePromise = undefined;
      throw err;
    });
  }
  return g.__lpStorePromise;
}

export async function shutdownStore(): Promise<void> {
  g.__lpStorePromise = undefined;
  g.__lpSeeded = false;
  await closeDbPool();
}

export function resetStoreForTests(customStore?: PersistenceStore) {
  g.__lpSeeded = false;
  g.__lpStorePromise = customStore ? Promise.resolve(customStore).then(async (s) => { await seedIfEmpty(s); return s; }) : undefined;
}
