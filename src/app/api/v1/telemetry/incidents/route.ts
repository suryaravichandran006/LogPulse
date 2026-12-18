import type { NextRequest } from "next/server";
import { getPool } from "@/db";
import { authenticateRequest } from "@/lib/server/auth";
import { telemetryReply } from "@/lib/server/telemetry";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  if (process.env.LOGPULSE_TELEMETRY_ENABLED !== "true") return telemetryReply(404, { error: "not_found" });
  const pool = getPool();
  if (!pool || process.env.LOGPULSE_STORAGE_MODE !== "postgres") return telemetryReply(503, { error: "telemetry_unavailable" });
  try {
    const auth = await authenticateRequest(req);
    if (!auth) return telemetryReply(401, { error: "authentication_required" });
    const [incidents, streams, queue] = await Promise.all([
      pool.query(`SELECT id,service,first_seen,last_seen,detail,delivery,attempts,sent_at FROM telemetry_incidents
        WHERE org_id=$1 AND expires_at>now() ORDER BY last_seen DESC LIMIT 50`, [auth.orgId]),
      pool.query(`SELECT service,watermark,updated_at,summary FROM telemetry_streams
        WHERE org_id=$1 AND expires_at>now() ORDER BY updated_at DESC LIMIT 100`, [auth.orgId]),
      pool.query(`SELECT state,count(*)::int AS batches,min(accepted_at) AS oldest FROM telemetry_batches
        WHERE org_id=$1 AND expires_at>now() AND state!='done' GROUP BY state`, [auth.orgId]),
    ]);
    return telemetryReply(200, { incidents: incidents.rows, streams: streams.rows, queue: queue.rows });
  } catch {
    return telemetryReply(503, { error: "telemetry_unavailable" });
  }
}
