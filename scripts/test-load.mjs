import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import pg from "pg";

const connectionString = process.env.LOGPULSE_TELEMETRY_TEST_DATABASE_URL;
assert.ok(connectionString, "Use a disposable migrated database");
const pool = new pg.Pool({connectionString});
const url = "http://127.0.0.1:3199";
const ids = [randomUUID(),randomUUID()];
const keys = Array.from({length: 4}, () => "lpi_" + randomBytes(32).toString("base64url"));
const digest = s => createHash("sha256").update(s).digest("hex");
const app = spawn(process.execPath, ["node_modules/next/dist/bin/next","start","-H","127.0.0.1","-p","3199"], {
  stdio: "inherit", env: {...process.env, DATABASE_URL:connectionString, LOGPULSE_STORAGE_MODE:"postgres",
    LOGPULSE_TELEMETRY_ENABLED:"true", LOGPULSE_SESSION_SECRET:randomBytes(32).toString("hex"), LOGPULSE_AUTH_MODE:"enforced"},
});
const timings = [];
async function send(index, batchId, start) {
  const events = Array.from({length:100}, (_,i) => ({timestamp:new Date(start+i).toISOString(),
    message:"GET /orders tenant-" + (index%2), severity:"info"}));
  const t = performance.now();
  const r = await fetch(url + "/api/v1/telemetry/ingest", {
    method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer " + keys[index]},
    body:JSON.stringify({batchId,events}), signal:AbortSignal.timeout(15000),
  });
  const body = await r.json();
  timings.push(performance.now()-t);
  return {status:r.status,body};
}
try {
  for (let i=0;i<100;i++) {
    if (await fetch(url + "/api/live").then(r=>r.ok,()=>false)) break;
    await sleep(100);
  }
  for (const org of ids) await pool.query("INSERT INTO organizations(id,name,slug) VALUES ($1,$1,$1)",[org]);
  for (const [i,key] of keys.entries()) await pool.query(
    "INSERT INTO telemetry_credentials(id,org_id,service,token_hash,expires_at) VALUES ($1,$2,$3,$4,now()+interval '1 hour')",
    [randomUUID(),ids[i%2], i<2?"checkout":"inventory",digest(key)]);
  const begin = Date.now();
  for(let s=0;s<60;s++) {
    const id = randomUUID();
    const responses = await Promise.all(keys.map((_,i)=>send(i,id,begin+s*1000-100)));
    for (const r of responses) assert.equal(r.status,202, JSON.stringify(r.body));
    await sleep(Math.max(0,begin+(s+1)*1000-Date.now()));
  }
  timings.sort((a,b)=>a-b);
  console.log({seconds:(Date.now()-begin)/1000,clients:4,accepted:timings.length*100,
    p95ms:timings[Math.ceil(timings.length*.95)-1], maxMs:timings.at(-1)});
  for(const [i,org] of ids.entries()) {
    const {rows:[stats]} = await pool.query(`SELECT count(*)::int AS batches,
      bool_and(events->0->>'message'=$2) AS isolated FROM telemetry_batches WHERE org_id=$1`,[org,"GET /orders tenant-"+i]);
    assert.deepEqual(stats,{batches:120,isolated:true});
  }
  await pool.query(`INSERT INTO telemetry_batches(org_id,service,batch_id,body_hash,events,expires_at)
    SELECT $1,'queue',gen_random_uuid(),$2,'[]',now()+interval '1 day' FROM generate_series(1,880)`,[ids[0],digest("queue")]);
  await pool.query("UPDATE telemetry_credentials SET quota_count=0 WHERE org_id=ANY($1::text[])", [ids]);
  const rejected = await send(0,randomUUID(),Date.now());
  assert.equal(rejected.status,429);
  assert.equal(rejected.body.error,"tenant_backlog_full");
  assert.equal((await send(1,randomUUID(),Date.now())).status,202);
  console.log("PASS: duplicate batch IDs across two tenants and two services, scoped backlog rejection");
} finally {
  if (app.exitCode===null && app.signalCode===null) {
    const closed=once(app,"exit");
    app.kill("SIGTERM");
    await closed;
  }
  await pool.query("DELETE FROM organizations WHERE id=ANY($1::text[])",[ids]);
  await pool.end();
}
