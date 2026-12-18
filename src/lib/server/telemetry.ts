import { createHash } from "node:crypto";
import { METRIC_NAMES } from "@/lib/engine/types";
import type { Pool } from "pg";
import { compileRedactor } from "@/lib/engine/redact";
import type { RedactionOptions } from "@/lib/engine/redact";

export const MAX_TELEMETRY_BYTES = 256 * 1024;
const MAX_EVENTS = 200;
const MAX_BATCHES_PER_MINUTE = 60;
const MAX_PENDING_BATCHES = 1000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export const SERVICE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const SEVERITIES = new Set(["debug", "info", "warn", "error", "fatal"]);
export const digestTelemetry = (s: string) => createHash("sha256").update(s).digest("hex");
export class TelemetryError extends Error {
  constructor(public status: number, public code: string) { super(code); }
}

export function telemetryReply(status: number, body: object) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...(status === 429 || status === 503 ? { "Retry-After": "60" } : {}) } });
}

export async function telemetryBody(req: Request, max = MAX_TELEMETRY_BYTES): Promise<unknown> {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
      ![null, "identity"].includes(req.headers.get("content-encoding"))) {
    throw new TelemetryError(415, "expected_uncompressed_json");
  }
  const bytes = await telemetryBytes(req, max);
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new TelemetryError(400, "invalid_json"); }
}

export async function telemetryBytes(req: Request, max = MAX_TELEMETRY_BYTES) {
  if (Number(req.headers.get("content-length")) > max) throw new TelemetryError(413, "body_too_large");
  if (!req.body) throw new TelemetryError(400, "invalid_json");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) {
        void reader.cancel().catch(() => {});
        throw new TelemetryError(413, "body_too_large");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    if (error instanceof TelemetryError) throw error;
    throw new TelemetryError(400, "invalid_json");
  } finally {
    reader.releaseLock();
  }
}

export function telemetryObject(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !Object.keys(value).every((key) => keys.includes(key))) throw new TelemetryError(400, "invalid_fields");
  return value as Record<string, unknown>;
}

export function normalizeBatch(input: unknown) {
  const { batchId, events } = telemetryObject(input, ["batchId", "events"]);
  if (typeof batchId !== "string" || !UUID.test(batchId) || !Array.isArray(events) ||
      events.length < 1 || events.length > MAX_EVENTS) throw new TelemetryError(400, "invalid_batch");
  const normalized = events.map((event) => {
    const { timestamp, severity, message, traceId, metrics, spanId, parentSpanId, durationMs, signal } = telemetryObject(event,
      ["timestamp", "severity", "message", "traceId", "metrics", "spanId", "parentSpanId", "durationMs", "signal"]);
    for (const span of [spanId, parentSpanId]) {
      if (span !== undefined && (!traceId || typeof span !== "string" || !/^(?!0{16})[a-f0-9]{16}$/i.test(span)))
        throw new TelemetryError(400, "invalid_span");
    }
    if ((parentSpanId && (!spanId || parentSpanId === spanId)) ||
        (durationMs !== undefined && (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0 || durationMs > 1e12)) ||
        (signal !== undefined && signal !== "metric" && signal !== "span"))
      throw new TelemetryError(400, "invalid_signal");
    if (traceId !== undefined && (typeof traceId !== "string" || !/^(?!0{32})[a-f0-9]{32}$/i.test(traceId)))
      throw new TelemetryError(400, "invalid_trace");
    const values = metrics === undefined ? undefined : telemetryObject(metrics, [...METRIC_NAMES]);
    if (values && !Object.values(values).every(v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e15))
      throw new TelemetryError(400, "invalid_metric");
    if (typeof timestamp !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(timestamp) ||
        typeof severity !== "string" || !SEVERITIES.has(severity) ||
        typeof message !== "string" || !message.trim() || message.length > 4096 || message.includes("\u0000")) {
      throw new TelemetryError(400, "invalid_event");
    }
    const date = new Date(timestamp);
    const ms = timestamp.includes(".") ? timestamp.replace(/\.(\d{1,3})Z$/, (_, match) => "." + match.padEnd(3, "0") + "Z") : timestamp.replace("Z", ".000Z");
    if (!Number.isFinite(date.valueOf()) || date.toISOString() !== ms ||
        date.getUTCFullYear() < 1990 || date.valueOf() > Date.now() + 300_000) throw new TelemetryError(400, "invalid_event_timestamp");
    return { timestamp: date.toISOString(), severity, message, ...(traceId ? { traceId: traceId.toLowerCase() } : {}),
      ...(typeof spanId === "string" ? { spanId: spanId.toLowerCase() } : {}),
      ...(typeof parentSpanId === "string" ? { parentSpanId: parentSpanId.toLowerCase() } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}), ...(signal ? { signal } : {}), ...(values ? { metrics: values } : {}) };
  });
  return { batchId: batchId.toLowerCase(), events: normalized };
}

export async function enqueueTelemetry(pool: Pool, tokenHash: string, batch: ReturnType<typeof normalizeBatch>) {
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = '5s'");
    // Serialize quota updates and revocation; resolve tenant and service from the credential only.
    const { rows: [key] } = await client.query<{ id: string; org_id: string; service: string }>(
      `SELECT id, org_id, service FROM telemetry_credentials
       WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`, [tokenHash],
    );
    if (!key) throw new TelemetryError(401, "invalid_ingestion_credential");
    const quota = await client.query(
      `UPDATE telemetry_credentials SET
         quota_count = CASE WHEN quota_minute = date_trunc('minute', now()) THEN quota_count + 1 ELSE 1 END,
         quota_minute = date_trunc('minute', now())
       WHERE id=$1 AND (quota_minute IS DISTINCT FROM date_trunc('minute', now()) OR quota_count < $2)`,
      [key.id, MAX_BATCHES_PER_MINUTE],
    );
    if (!quota.rowCount) throw new TelemetryError(429, "credential_rate_limit");
    const { rows: [org] } = await client.query<{ retention_days: number }>(
      "SELECT retention_days FROM organizations WHERE id=$1 FOR UPDATE", [key.org_id],
    );
    if (!org) throw new TelemetryError(401, "invalid_ingestion_credential");
    const { rows: [settings] } = await client.query<{ config: { redaction?: RedactionOptions } }>(
      "SELECT config FROM app_settings WHERE org_id=$1 ORDER BY updated_at DESC LIMIT 1", [key.org_id],
    );
    const redact = compileRedactor({ emails: true, customPatterns: settings?.config?.redaction?.customPatterns ?? [] });
    const events = batch.events.map((event) => ({ ...event, message: redact(event.message).text }));
    const json = JSON.stringify(events);
    if (Buffer.byteLength(json) > MAX_TELEMETRY_BYTES) throw new TelemetryError(413, "redacted_body_too_large");
    const hash = digestTelemetry(json);
    const scope = [key.org_id, key.service, batch.batchId];
    const { rows: [previous] } = await client.query<{ body_hash: string }>(
      "SELECT body_hash FROM telemetry_batches WHERE org_id=$1 AND service=$2 AND batch_id=$3 AND expires_at > now()",
      scope,
    );
    if (previous) {
      await client.query("COMMIT");
      committed = true;
      if (previous.body_hash !== hash) throw new TelemetryError(409, "batch_id_conflict");
      return { batchId: batch.batchId, accepted: events.length, duplicate: true };
    }
    const { rows: [limit] } = await client.query<{ full: boolean }>(
      "SELECT COUNT(*) >= $2 AS full FROM telemetry_batches WHERE org_id=$1 AND state='queued' AND expires_at > now()", [key.org_id, MAX_PENDING_BATCHES],
    );
    if (limit.full) {
      await client.query("COMMIT");
      committed = true;
      throw new TelemetryError(429, "tenant_backlog_full");
    }
    await client.query(
      `INSERT INTO telemetry_batches(org_id, service, batch_id, body_hash, events, expires_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,now()+make_interval(days => $6))
       ON CONFLICT (org_id, service, batch_id) DO UPDATE SET
       body_hash=EXCLUDED.body_hash, events=EXCLUDED.events, expires_at=EXCLUDED.expires_at, accepted_at=now(), state='queued', attempts=0, due_at=now()`,
      [...scope, hash, json, Math.max(1, Math.min(90, org.retention_days))],
    );
    await client.query("COMMIT");
    return { batchId: batch.batchId, accepted: events.length, duplicate: false };
  } catch (error) {
    if (!committed) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
