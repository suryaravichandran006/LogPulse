// Run against a disposable migrated database after building both app and monitor.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

const database = process.env.LOGPULSE_TELEMETRY_TEST_DATABASE_URL;
assert.ok(database, "Set LOGPULSE_TELEMETRY_TEST_DATABASE_URL to a disposable database");
const pool = new pg.Pool({ connectionString: database, connectionTimeoutMillis: 3000 });
const org = randomUUID();
const sdk = process.argv.includes("--sdk");
const dbToken = "lpi_" + randomBytes(32).toString("base64url");
const token = "lpi_" + randomBytes(32).toString("base64url");
const secret = randomBytes(32).toString("hex");
const deliveries = [];
const receiver = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const timestamp = req.headers["x-logpulse-timestamp"];
  const mac = createHmac("sha256", secret).update(timestamp + "." + body).digest("hex");
  assert.equal(mac, req.headers["x-logpulse-signature"]);
  const payload = JSON.parse(body);
  assert.equal(payload.id, req.headers["idempotency-key"]);
  if (!sdk) assert.equal(payload.service, "checkout");
  deliveries.push(body);
  res.writeHead(!sdk && deliveries.length === 1 ? 503 : 204).end();
});
const children = [];
function start(args, extra) {
  const child = spawn(process.execPath, args, {
    stdio: "inherit", env: { ...process.env, DATABASE_URL: database, ...extra },
  });
  children.push(child);
  return child;
}
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "exit");
  child.kill("SIGKILL");
  await closed;
}
async function until(check) {
  const end = Date.now() + 60000;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(150);
  }
  throw new Error("Timed out waiting for " + check);
}
const origin = "http://127.0.0.1:3198";
const startTime = Math.floor(Date.now()/60000)*60000 - 120*60000;
function send(offset, count, failure, auth = token) {
  const logRecords = Array.from({length: count}, (_,i) => ({
    timeUnixNano: String(startTime + (offset + i)*30000) + "000000",
    severityNumber: failure ? 17 : 9,
    body: {stringValue: failure ? "ERROR database connection timeout" : "request completed"},
  }));
  return fetch(origin + "/api/v1/logs", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + auth },
    body: JSON.stringify({resourceLogs: [{scopeLogs: [{logRecords}]}]}),
    signal: AbortSignal.timeout(10000),
  });
}
try {
  await pool.query("INSERT INTO organizations(id,name,slug) VALUES ($1,$1,$1)", [org]);
  await pool.query(`INSERT INTO telemetry_credentials(id,org_id,service,token_hash,expires_at)
    VALUES ($1,$2,'checkout',$3,now()+interval '1 hour')`,
    [randomUUID(), org, createHash("sha256").update(token).digest("hex")]);
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const worker = () => start(["build/monitor.cjs"], {
    LOGPULSE_MONITOR_ORG: org, LOGPULSE_ALERT_URL: "http://127.0.0.1:" + receiver.address().port,
    LOGPULSE_ALERT_SECRET: secret,
  });
  start(["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "3198"], {
    LOGPULSE_TELEMETRY_ENABLED: "true", LOGPULSE_STORAGE_MODE: "postgres",
    LOGPULSE_SESSION_SECRET: randomBytes(32).toString("hex"), LOGPULSE_AUTH_MODE: "enforced",
  });
  await until(() => fetch(origin + "/api/live").then(r => r.ok, () => false));
  assert.equal((await send(0, 1, false, "bad")).status, 401);
  if (sdk) {
    await pool.query(`INSERT INTO telemetry_credentials(id,org_id,service,token_hash,expires_at)
      VALUES ($1,$2,'db',$3,now()+interval '1 hour')`,
      [randomUUID(), org, createHash("sha256").update(dbToken).digest("hex")]);
    worker();
    const sender = spawn("python3", ["scripts/otel-source.py"], {
      env: { ...process.env, TEST_CHECKOUT: token, TEST_DB: dbToken, TEST_ORIGIN: origin }, stdio:"inherit",
    });
    assert.equal((await once(sender,"exit"))[0], 0);
    await until(async () => !(await pool.query("SELECT 1 FROM telemetry_batches WHERE org_id=$1 AND state!='done'", [org])).rowCount);
    const rows = (await pool.query("SELECT service,history AS events FROM telemetry_streams WHERE org_id=$1", [org])).rows;
    const events = rows.flatMap(r => r.events);
    assert.equal(events.filter(e => e.signal === "span").length, 80);
    assert.equal(events.filter(e => !e.signal).length, 380);
    assert.ok(events.some(e => e.metrics?.queue_depth === 42));
    await until(() => deliveries.length > 0);
    await until(async () => (await pool.query("SELECT 1 FROM telemetry_incidents WHERE org_id=$1 AND delivery='sent'", [org])).rowCount);
    const result = (await pool.query("SELECT detail FROM telemetry_incidents WHERE org_id=$1", [org])).rows;
    assert.equal(result.length,1);
    assert.deepEqual(result[0].detail.incident.affectedServices.sort(), ["checkout","db"]);
    assert.equal(result[0].detail.incident.hypotheses[0].service, "db");
    assert.ok(result[0].detail.traceEvidence.length);
    assert.equal(deliveries.length,1);
    const alert = JSON.parse(deliveries[0]);
    assert.equal(alert.rootCauseCandidate, "db");
    assert.deepEqual(alert.affectedServices.sort(), ["checkout","db"]);
    if (process.argv.includes("--restore")) {
      // Use the disposable CI service's own client and a new database. No
      // writes to the source database during recovery verification.
      const container = process.env.PG_SERVICE;
      assert.match(container, /^[a-f0-9]{12,64}$/);
      const target = "restore_" + randomBytes(8).toString("hex");
      const run = (args, input) => execFileSync("docker", ["exec","-i",container,...args],
        { input, maxBuffer: 64*1024*1024 });
      const dump = run(["pg_dump","-U","logpulse","-Fc","logpulse"]);
      run(["createdb","-U","logpulse",target]);
      run(["pg_restore","--exit-on-error","-U","logpulse","-d",target],dump);
      const restored = new URL(database);
      restored.pathname = "/" + target;
      const check = new pg.Client({connectionString:restored.href});
      await check.connect();
      try {
        const recovered = await check.query(
          "SELECT detail FROM telemetry_incidents WHERE org_id=$1 AND delivery='sent'", [org]);
        assert.deepEqual(recovered.rows, result);
        assert.equal((await check.query("SELECT 1 FROM telemetry_streams WHERE org_id=$1", [org])).rowCount, 2);
      } finally {
        await check.end();
      }
    }
    console.log("PASS: Python OTLP SDK", events.length, "records,", result[0].detail.traceEvidence[0].summary);
  } else {
    const first = worker();
    assert.equal((await send(0, 190, false)).status, 200);
    await until(async () => (await pool.query("SELECT 1 FROM telemetry_streams WHERE org_id=$1", [org])).rowCount);
    assert.equal(deliveries.length, 0);
    const results = await Promise.all(Array.from({length: 12}, () => send(190, 40, true)));
    assert.ok(results.every(r => r.status === 200));
    const incidents = async () => (await pool.query("SELECT delivery,attempts FROM telemetry_incidents WHERE org_id=$1", [org])).rows;
    await until(async () => (await incidents())[0]?.attempts === 1);
    await stop(first);
    worker();
    worker();
    await until(async () => (await incidents())[0]?.delivery === "sent");
    assert.deepEqual(await incidents(), [{ delivery: "sent", attempts: 2 }]);
    assert.equal(deliveries.length, 2);
    assert.equal(deliveries[0], deliveries[1]);
    const batches = await pool.query("SELECT state FROM telemetry_batches WHERE org_id=$1", [org]);
    assert.deepEqual(batches.rows, [{ state: "done" }, { state: "done" }]);
    console.log("PASS: OTLP → PostgreSQL → incident → signed webhook, 503, process restart, retry and dedupe");
  }
} finally {
  await Promise.all(children.map(stop));
  receiver.close();
  await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
  await pool.end();
}
