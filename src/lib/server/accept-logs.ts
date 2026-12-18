import { getPool } from "@/db";
import { digestTelemetry, enqueueTelemetry, normalizeBatch, telemetryBody, TelemetryError, telemetryReply } from "@/lib/server/telemetry";
import { shipperLogs } from "./shipper";
import { otlpLogs } from "./otlp";

export async function acceptLogs(req: Request, format: "structured" | "otlp" | "shipper") {
  if (process.env.LOGPULSE_TELEMETRY_ENABLED !== "true") return telemetryReply(404, { error: "not_found" });
  const token = /^Bearer (lpi_[A-Za-z0-9_-]{43})$/i.exec(req.headers.get("Authorization") ?? "")?.[1];
  if (!token) return telemetryReply(401, { error: "invalid_ingestion_credential" });
  const pool = getPool();
  if (!pool || process.env.LOGPULSE_STORAGE_MODE !== "postgres") return telemetryReply(503, { error: "telemetry_unavailable" });
  try {
    const decode = { otlp: otlpLogs, structured: normalizeBatch, shipper: shipperLogs }[format];
    const batch = decode(await telemetryBody(req));
    const receipt = await enqueueTelemetry(pool, digestTelemetry(token), batch);
    return format === "otlp" ? telemetryReply(200, {}) : telemetryReply(receipt.duplicate ? 200 : 202, receipt);
  } catch (error) {
    return error instanceof TelemetryError
      ? telemetryReply(error.status, { error: error.code })
      : telemetryReply(503, { error: "telemetry_unavailable" });
  }
}
