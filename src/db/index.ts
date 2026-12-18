import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

const globalForDb = globalThis as typeof globalThis & {
  __arenaNextJsPostgresqlPool?: Pool;
  __arenaNextJsDb?: NodePgDatabase<typeof schema>;
};

export function getPool(): Pool | null {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) return null;
  if (!globalForDb.__arenaNextJsPostgresqlPool) {
    globalForDb.__arenaNextJsPostgresqlPool = new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 2000,
      idleTimeoutMillis: 30000,
      max: 10,
    });
  }
  return globalForDb.__arenaNextJsPostgresqlPool;
}

export function getDb(): NodePgDatabase<typeof schema> | null {
  const p = getPool();
  if (!p) return null;
  if (!globalForDb.__arenaNextJsDb) {
    globalForDb.__arenaNextJsDb = drizzle(p, { schema });
  }
  return globalForDb.__arenaNextJsDb;
}

export async function closeDbPool(): Promise<void> {
  const p = globalForDb.__arenaNextJsPostgresqlPool;
  if (p) {
    globalForDb.__arenaNextJsPostgresqlPool = undefined;
    globalForDb.__arenaNextJsDb = undefined;
    await p.end().catch(() => {});
  }
}

export const pool = getPool();
export const db = getDb();
