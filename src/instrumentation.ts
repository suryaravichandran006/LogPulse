/**
 * Next.js server instrumentation hook: validates runtime startup configuration
 * and registers graceful shutdown handlers to drain PostgreSQL connections.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { logger } = await import("@/lib/server/logger");
  const { shutdownStore } = await import("@/db/provider");

  logger.info("server.startup", {
    nodeEnv: process.env.NODE_ENV ?? "development",
    storageMode: process.env.LOGPULSE_STORAGE_MODE ?? (process.env.DATABASE_URL ? "postgres" : "auto"),
    authMode: process.env.LOGPULSE_AUTH_MODE ?? (process.env.NODE_ENV === "production" ? "enforced" : "auto"),
  });

  const g = globalThis as typeof globalThis & { __lpShutdownRegistered?: boolean };
  if (g.__lpShutdownRegistered) return;
  g.__lpShutdownRegistered = true;

  const shutdown = async (signal: string) => {
    logger.info("server.shutdown_start", { signal });
    try {
      await Promise.race([
        shutdownStore(),
        new Promise<void>((resolve) => setTimeout(resolve, 4_000)),
      ]);
      logger.info("server.shutdown_complete", { signal });
    } catch (e) {
      logger.error("server.shutdown_error", { signal, err: e });
    }
  };

  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
}
