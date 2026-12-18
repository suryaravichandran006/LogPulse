import { randomBytes, randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { getPool } from "@/db";
import { authenticateRequest, verifyOriginAndCsrf } from "@/lib/server/auth";
import { digestTelemetry, SERVICE, telemetryBody, TelemetryError, telemetryObject, telemetryReply } from "@/lib/server/telemetry";

export const runtime = "nodejs";

async function manage(req: NextRequest, revoke: boolean) {
  if (process.env.LOGPULSE_TELEMETRY_ENABLED !== "true") return telemetryReply(404, { error: "not_found" });
  const pool = getPool();
  if (!pool || process.env.LOGPULSE_STORAGE_MODE !== "postgres") return telemetryReply(503, { error: "telemetry_unavailable" });
  try {
    const auth = await authenticateRequest(req);
    if (!auth) return telemetryReply(401, { error: "authentication_required" });
    if (auth.role !== "admin" || !verifyOriginAndCsrf(req, auth).ok) return telemetryReply(403, { error: "forbidden" });
    const body = telemetryObject(await telemetryBody(req, 4096), revoke ? ["credentialId"] : ["service", "days"]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (revoke) {
        const { credentialId } = body;
        if (typeof credentialId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(credentialId))
          throw new TelemetryError(400, "invalid_credential_id");
        const updated = await client.query(
          "UPDATE telemetry_credentials SET revoked_at=now() WHERE id=$1 AND org_id=$2 AND revoked_at IS NULL",
          [credentialId, auth.orgId],
        );
        if (!updated.rowCount) throw new TelemetryError(404, "credential_not_found");
        await client.query("INSERT INTO audit_log(org_id,actor_id,actor_role,action,resource_type,resource_id) VALUES ($1,$2,'admin','telemetry.revoke','credential',$3)", [auth.orgId, auth.user.id, credentialId]);
        await client.query("COMMIT");
        return telemetryReply(200, { credentialId, revoked: true });
      }
      const { service, days } = body;
      if (typeof service !== "string" || !SERVICE.test(service) || typeof days !== "number" ||
          !Number.isInteger(days) || days < 1 || days > 90) throw new TelemetryError(400, "invalid_scope_or_expiry");
      const id = randomUUID();
      const token = "lpi_" + randomBytes(32).toString("base64url");
      const result = await client.query<{ expires_at: Date }>(
        `INSERT INTO telemetry_credentials(id, org_id, service, token_hash, created_by, expires_at)
         VALUES ($1,$2,$3,$4,$5,now()+make_interval(days => $6)) RETURNING expires_at`,
        [id, auth.orgId, service, digestTelemetry(token), auth.user.id, days],
      );
      await client.query("INSERT INTO audit_log(org_id,actor_id,actor_role,action,resource_type,resource_id) VALUES ($1,$2,'admin','telemetry.issue','credential',$3)", [auth.orgId, auth.user.id, id]);
      await client.query("COMMIT");
      return telemetryReply(201, { credentialId: id, service, expiresAt: result.rows[0].expires_at, token });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    return error instanceof TelemetryError
      ? telemetryReply(error.status, { error: error.code })
      : telemetryReply(503, { error: "telemetry_unavailable" });
  }
}

export const POST = (req: NextRequest) => manage(req, false);
export const DELETE = (req: NextRequest) => manage(req, true);
