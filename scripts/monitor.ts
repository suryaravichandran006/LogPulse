import { Pool } from "pg";
import { setTimeout as sleep } from "node:timers/promises";
import { alertDestination } from "../src/lib/server/monitor";
import { maintain, workOnce } from "../src/lib/server/monitor-worker";

async function main() {
  const { DATABASE_URL, LOGPULSE_MONITOR_ORG: org, LOGPULSE_ALERT_URL, LOGPULSE_ALERT_SECRET } = process.env;
  if (!DATABASE_URL || !org) throw new Error("missing_configuration");
  const destination = alertDestination(LOGPULSE_ALERT_URL ?? "", LOGPULSE_ALERT_SECRET ?? "");
  const max = Number(process.env.LOGPULSE_MONITOR_CONNECTIONS ?? 4);
  if (!Number.isInteger(max) || max < 1 || max > 4) throw new Error("invalid_monitor_pool");
  const pool = new Pool({ connectionString: DATABASE_URL, max, connectionTimeoutMillis: 5000 });
  pool.on("error", () => console.error("monitor_connection_error"));
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { stopping = true; });
  async function loop(task: () => Promise<boolean>) {
    while (!stopping) {
      try {
        if (!await task()) await sleep(1000);
      } catch (error) {
        console.error("monitor_storage_error", (error as NodeJS.ErrnoException).code ?? "unknown");
        await sleep(5000);
      }
    }
  }
  let nextSweep = 0;
  await Promise.all([
    loop(async () => {
      if (Date.now() >= nextSweep) {
        await maintain(pool, org!);
        nextSweep = Date.now() + 60000;
      }
      return false;
    }),
    loop(() => workOnce(pool, org!)),
    loop(() => workOnce(pool, org!, destination)),
  ]);
  await pool.end();
}

main().catch(() => { console.error("Monitor startup failed. Check database, organization and webhook configuration."); process.exitCode = 1; });
