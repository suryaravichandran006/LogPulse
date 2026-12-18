import pg from "pg";

async function run() {
  const url = process.env.DATABASE_URL;
  const rawLimit = process.argv[2] ?? "500";
  if (!url || !/^(?:[1-9]\d{0,2}|1000)$/.test(rawLimit) || process.argv.length > 3) {
    console.error("Usage: set DATABASE_URL and run node scripts/purge-telemetry.mjs [1-1000]");
    process.exitCode = 2;
    return;
  }
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000, statement_timeout: 10000 });
  try {
    await client.connect();
    const result = await client.query(
      `WITH expired AS MATERIALIZED (
         SELECT org_id, service, batch_id
         FROM telemetry_batches
         WHERE expires_at <= now()
         ORDER BY expires_at, org_id, service, batch_id
         LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       DELETE FROM telemetry_batches AS batch USING expired
       WHERE (batch.org_id, batch.service, batch.batch_id) =
             (expired.org_id, expired.service, expired.batch_id)
         AND batch.expires_at <= now()`,
      [Number(rawLimit)],
    );
    console.log(JSON.stringify({ purged: result.rowCount, limit: Number(rawLimit) }));
  } catch {
    console.error("Telemetry purge failed. Check PostgreSQL connectivity, permissions and migration status.");
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
}

await run();
