import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { digestTelemetry, enqueueTelemetry, normalizeBatch, telemetryBody } from "./telemetry";

const body = (message = "password=do-not-persist user@example.com") => ({
  batchId: randomUUID(), events: [{ timestamp: "2026-01-01T00:00:00Z", severity: "error", message }],
});

it("rejects caller-supplied tenant/service fields and impossible times", () => {
  expect(() => normalizeBatch({ ...body(), orgId: "other" })).toThrow("invalid_fields");
  const value = body();
  value.events[0].timestamp = "2026-02-30T00:00:00Z";
  expect(() => normalizeBatch(value)).toThrow("invalid_event_timestamp");
});

it("checks streaming bytes even without Content-Length and rejects non-JSON bodies", async () => {
  await expect(telemetryBody(new Request("http://localhost", { method: "POST", headers: { "content-type": "application/json" }, body: '"abcdef"' }), 5)).rejects.toMatchObject({ status: 413 });
  await expect(telemetryBody(new Request("http://localhost", { method: "POST", body: "{}" }))).rejects.toMatchObject({ status: 415 });
});

it.runIf(Boolean(process.env.LOGPULSE_TELEMETRY_TEST_DATABASE_URL))("persists redacted batches, scopes dedupe, and rejects revoked credentials in PostgreSQL", async () => {
  const pool = new Pool({ connectionString: process.env.LOGPULSE_TELEMETRY_TEST_DATABASE_URL });
  const a = randomUUID(), b = randomUUID();
  const keyA = digestTelemetry(randomUUID()), keyB = digestTelemetry(randomUUID());
  try {
    await pool.query(readFileSync("drizzle/0000_init.sql", "utf8"));
    await pool.query(readFileSync("drizzle/0001_telemetry_ingress.sql", "utf8"));
    await pool.query(readFileSync("drizzle/0002_monitor.sql", "utf8"));
    await pool.query("INSERT INTO organizations(id,name,slug) VALUES ($1,$1,$1),($2,$2,$2)", [a, b]);
    await pool.query("INSERT INTO telemetry_credentials(id,org_id,service,token_hash,expires_at) VALUES ($1,$2,'api',$3,now() + interval '1 day'),($4,$5,'api',$6,now() + interval '1 day')",
      [randomUUID(), a, keyA, randomUUID(), b, keyB]);
    const input = body();
    const batch = normalizeBatch(input);
    const results = await Promise.all([enqueueTelemetry(pool, keyA, batch), enqueueTelemetry(pool, keyA, batch)]);
    expect(results.map((result) => result.duplicate).sort()).toEqual([false, true]);
    expect((await enqueueTelemetry(pool, keyB, batch)).duplicate).toBe(false);
    const conflict = normalizeBatch({ ...body("different"), batchId: input.batchId });
    await expect(enqueueTelemetry(pool, keyA, conflict)).rejects.toMatchObject({ status: 409 });
    const queued = await pool.query("SELECT org_id, service, events FROM telemetry_batches WHERE batch_id=$1", [input.batchId]);
    expect(queued.rows).toHaveLength(2);
    expect(queued.rows.map((row) => row.org_id).sort()).toEqual([a, b].sort());
    expect(queued.rows[0].events[0].message).toEqual("password=[REDACTED] [REDACTED_EMAIL]");
    await pool.query("UPDATE telemetry_credentials SET revoked_at=now() WHERE org_id=$1", [a]);
    await expect(enqueueTelemetry(pool, keyA, normalizeBatch(body()))).rejects.toMatchObject({ status: 401 });
    const expired = [randomUUID(), randomUUID(), randomUUID()];
    await pool.query(
      `INSERT INTO telemetry_batches(org_id,service,batch_id,body_hash,events,expires_at)
       SELECT $1,'api',id,$2,'[]'::jsonb,now()-interval '1 day' FROM unnest($3::uuid[]) AS id`,
      [a, keyA, expired],
    );
    const sweep = async () => {
      const result = await promisify(execFile)(process.execPath, ["scripts/purge-telemetry.mjs", "1"], {
        env: { ...process.env, DATABASE_URL: process.env.LOGPULSE_TELEMETRY_TEST_DATABASE_URL },
      });
      return JSON.parse(result.stdout).purged;
    };
    expect(await Promise.all([sweep(), sweep()])).toEqual([1, 1]);
    expect((await pool.query("SELECT batch_id FROM telemetry_batches WHERE batch_id = ANY($1::uuid[])", [expired])).rows).toHaveLength(1);
    expect(await sweep()).toBe(1);
    expect(await sweep()).toBe(0);
    expect((await pool.query("SELECT org_id FROM telemetry_batches WHERE batch_id=$1", [input.batchId])).rows).toHaveLength(2);
  } finally {
    await pool.query("DELETE FROM organizations WHERE id IN ($1,$2)", [a, b]);
    await pool.end();
  }
});
