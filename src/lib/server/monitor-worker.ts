import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { analyzeStream, deliver, type alertDestination, type Sample } from "./monitor";
import type { normalizeBatch } from "./telemetry";

type Destination = ReturnType<typeof alertDestination>;
type Batch = { batch_id: string; service: string; events: ReturnType<typeof normalizeBatch>["events"]; expires_at: Date };
type Alert = { id: string; payload: object };

async function processBatch(db: PoolClient, org: string, batch: Batch) {
  const scope = [org, batch.service];
  // An earlier transaction may commit a backdated batch after the head query.
  // Serialize that race as well as ordinary SKIP LOCKED claims.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [org]);
  const { rows: [stream] } = await db.query<{history: Sample[]}>(
    "SELECT history FROM telemetry_streams WHERE org_id=$1 AND service=$2 AND expires_at>now() FOR UPDATE", scope);
  // Serialize the tenant snapshot with incident creation, while other tenants run independently.
  const { rows: peers } = await db.query<{service: string; history: Sample[]}>(
    `SELECT service,history FROM telemetry_streams WHERE org_id=$1 AND service<>$2 AND expires_at>now()
     ORDER BY updated_at DESC,service LIMIT 7`, scope);
  const { rows: [settings] } = await db.query(
    "SELECT config FROM app_settings WHERE org_id=$1 ORDER BY updated_at DESC LIMIT 1", [org]);
  const { samples, summary, watermark, incidents } = analyzeStream(
    batch.service, stream?.history ?? [], batch.events, batch.expires_at.getTime(), settings?.config, peers);
  await db.query(
    `INSERT INTO telemetry_streams(org_id,service,history,summary,watermark,expires_at)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (org_id,service) DO UPDATE SET history=excluded.history,summary=excluded.summary,
     watermark=excluded.watermark,updated_at=clock_timestamp(),expires_at=excluded.expires_at`,
    [...scope, JSON.stringify(samples), summary, watermark, new Date(Math.max(...samples.map(s => s.expiry)))]);
  for (const detail of incidents) {
    const incident = detail.incident;
    const first = new Date(incident.firstObservedMs);
    const last = new Date(incident.lastObservedMs);
    // Engine ids are relative to a moving baseline. Coalesce overlapping service episodes.
    const fields = { severity: incident.severity, riskScore: incident.riskScore, title: incident.title,
      affectedServices: incident.affectedServices, rootCauseCandidate: incident.hypotheses[0]?.service };
    // Allow sibling services to report before the first delivery. Never
    // modify a payload once the recipient may have seen its idempotency key.
    const existing = await db.query(
      `UPDATE telemetry_incidents SET last_seen=greatest(last_seen,$4),first_seen=least(first_seen,$3),
         detail=CASE WHEN jsonb_array_length(detail->'incident'->'affectedServices') <= cardinality($2::text[])
           THEN $5 ELSE detail END,
         payload=CASE WHEN delivery='queued' AND attempts=0 AND due_at>clock_timestamp()
           AND jsonb_array_length(detail->'incident'->'affectedServices') <= cardinality($2::text[])
           THEN payload || $6::jsonb ELSE payload END
       WHERE org_id=$1 AND (service=ANY($2::text[]) OR (detail->'incident'->'affectedServices') ?| $2::text[])
         AND first_seen <= $4 AND last_seen >= $3 AND expires_at>now()`,
      [org, incident.affectedServices, first, last, detail, fields]);
    if (existing.rowCount) continue;
    const id = randomUUID();
    const payload = { id, service: batch.service, firstObserved: first, ...fields };
    await db.query(
      `INSERT INTO telemetry_incidents(org_id,service,id,first_seen,last_seen,detail,payload,expires_at,due_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '5 seconds')`, [...scope, id, first, last, detail, payload, batch.expires_at]);
  }
  await db.query(
    `UPDATE telemetry_batches SET state='done',events='[]' WHERE org_id=$1 AND service=$2 AND batch_id=$3`,
    [...scope, batch.batch_id]);
}

// Lock only the oldest unfinished batch per stream, even when another replica
// holds it or it is backing off. PostgreSQL releases claims on disconnect.
const nextBatch = `SELECT service,batch_id,events,expires_at FROM telemetry_batches b
  WHERE org_id=$1 AND state='queued' AND due_at<=now() AND expires_at>now()
    AND NOT EXISTS (SELECT FROM telemetry_batches older WHERE older.org_id=b.org_id AND older.service=b.service
      AND older.state='queued' AND older.expires_at>now()
      AND (older.accepted_at,older.batch_id)<(b.accepted_at,b.batch_id))
  ORDER BY due_at,accepted_at LIMIT 1 FOR UPDATE OF b SKIP LOCKED`;
const nextAlert = `SELECT id,payload FROM telemetry_incidents WHERE org_id=$1 AND delivery='queued'
  AND due_at<=now() AND expires_at>now() ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED`;

export async function workOnce(pool: Pool, org: string, destination?: Destination) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL idle_in_transaction_session_timeout='60s'");
    await db.query("SET LOCAL statement_timeout='15s'");
    const { rows: [job] } = await db.query<Batch | Alert>(destination ? nextAlert : nextBatch, [org]);
    if (!job) {
      await db.query("COMMIT");
      return false;
    }
    await db.query("SAVEPOINT claimed");
    try {
      if ("batch_id" in job) {
        await processBatch(db, org, job);
      } else {
        await deliver(destination!, job.id, job.payload);
        await db.query("UPDATE telemetry_incidents SET delivery='sent',sent_at=clock_timestamp(),attempts=attempts+1 WHERE org_id=$1 AND id=$2", [org, job.id]);
      }
    } catch {
      await db.query("ROLLBACK TO SAVEPOINT claimed");
      const batch = "batch_id" in job;
      const table = batch ? "telemetry_batches" : "telemetry_incidents";
      const column = batch ? "state" : "delivery";
      const where = batch ? "service=$2 AND batch_id=$3" : "id=$2";
      const retry = await db.query(
        `UPDATE ${table} SET attempts=attempts+1,
         due_at=clock_timestamp()+interval '2 seconds'*power(2,attempts),
         ${column}=CASE WHEN attempts>=7 THEN 'dead' ELSE 'queued' END
         WHERE org_id=$1 AND ${where} RETURNING attempts`,
        batch ? [org, job.service, job.batch_id] : [org, job.id]);
      console.error(JSON.stringify({ event: "monitor_attempt_failed", table, attempts: retry.rows[0].attempts }));
    }
    await db.query("COMMIT");
    return true;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

// Bound maintenance per pass, including streams that have stopped sending.
export async function maintain(pool: Pool, org: string) {
  for (const table of ["telemetry_batches", "telemetry_incidents", "telemetry_streams"]) {
    await pool.query(`DELETE FROM ${table} WHERE ctid IN
      (SELECT ctid FROM ${table} WHERE org_id=$1 AND expires_at<=now()
       LIMIT 500 FOR UPDATE SKIP LOCKED)`, [org]);
  }
  await pool.query(`WITH stale AS MATERIALIZED (
    SELECT org_id,service,history FROM telemetry_streams
    WHERE org_id=$1 AND expires_at>now() AND jsonb_path_exists(history,
      '$[*] ? (@.expiry <= $time)', jsonb_build_object('time',extract(epoch FROM now())*1000))
    LIMIT 10 FOR UPDATE SKIP LOCKED
  ) UPDATE telemetry_streams t SET history=(
      SELECT jsonb_agg(e) FROM jsonb_array_elements(stale.history) e
      WHERE (e->>'expiry')::bigint > extract(epoch FROM now())*1000)
    FROM stale WHERE t.org_id=stale.org_id AND t.service=stale.service`, [org]);
}
