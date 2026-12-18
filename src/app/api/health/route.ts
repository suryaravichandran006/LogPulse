import { getStore } from "@/db/provider";
import { logger } from "@/lib/server/logger";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const store = await getStore();
    const health = await store.healthCheck();
    return Response.json(
      {
        ok: health.ok,
        service: "logpulse-ai",
        storageMode: health.mode,
        detail: process.env.NODE_ENV === "production" ? (health.ok ? "ready" : "unavailable") : health.detail,
        timestamp: new Date().toISOString(),
      },
      {
        status: health.ok ? 200 : 503,
        headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      },
    );
  } catch (e) {
    logger.error("Health check failed", { err: e });
    return Response.json(
      { ok: false, error: "Service unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
    );
  }
}
