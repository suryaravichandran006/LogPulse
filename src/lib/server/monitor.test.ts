import { shipperLogs } from "./shipper";
import { createHmac, randomBytes } from "node:crypto";
import { normalizeBatch } from "./telemetry";
import { expect, it, vi } from "vitest";
import { analyzeStream, rollingSamples, alertDestination, deliver } from "./monitor";
import { otlpLogs } from "./otlp";

function logs(start: number, windows: number, fail: boolean) {
  return { resourceLogs: [{ scopeLogs: [{ logRecords: Array.from({length: windows * 10}, (_,i) => ({
    timeUnixNano: String(start + i * 30000) + "000000", severityNumber: fail ? 17 : 9,
    body: { stringValue: fail ? "ERROR database connection timeout" : "request completed" },
  })) }] }] };
}

it("detects an OTLP error burst across batches with all five stages", {timeout: 30000}, () => {
  const start = Math.floor(Date.now()/60000)*60000 - 120 * 60000;
  const expiry = Date.now() + 60000;
  const normal = otlpLogs(logs(start, 19, false));
  const baseline = analyzeStream("checkout", [], normal.events, expiry);
  expect(baseline.incidents).toHaveLength(0);
  const burst = otlpLogs(logs(start + 95 * 60000, 4, true));
  const result = analyzeStream("checkout", baseline.samples, burst.events, expiry);
  expect(result.summary.stages).toHaveLength(5);
  expect(result.incidents.length).toBeGreaterThan(0);
  expect(result.incidents[0].advice.finding).toBeTruthy();
  expect(result.incidents[0].recommendations.length).toBeGreaterThan(0);
  expect(analyzeStream("checkout", result.samples, burst.events, expiry).samples).toHaveLength(230);
});

it("bounds high-volume history and keeps the baseline, newest time and expiry", () => {
  const start = Math.floor(Date.now()/60000)*60000 - 120*60000;
  const expiry = Date.now() + 60000;
  const baseline = otlpLogs(logs(start, 19, false)).events;
  const rows = Array.from({length: 10000}, (_,i) => ({
    timestamp: new Date(start + 110*60000 + i).toISOString(), severity: "error", message: "timeout",
  }));
  const expired = { ...rows[0], message: "expired", expiry: 1 };
  let samples = rollingSamples([expired], baseline, expiry, 5, 90);
  for (let i=0; i<rows.length; i+=200) samples = rollingSamples(samples, rows.slice(i,i+200), expiry, 5, 90);
  expect(samples.length).toBeLessThanOrEqual(6000);
  expect(samples[0].timestamp).toEqual(baseline[0].timestamp);
  expect(samples.at(-1)?.timestamp).toEqual(rows.at(-1)?.timestamp);
  expect(samples.some(s => s.message === "expired")).toBe(false);
});

it("rejects malformed OTLP envelopes, invalid trace ids and unrecognized metrics", () => {
  expect(() => otlpLogs({resourceLogs: [null]})).toThrow("invalid_otlp");
  const batch = otlpLogs(logs(Date.now()-600000, 1, false));
  const event = batch.events[0];
  expect(() => normalizeBatch({...batch,events:[{...event,traceId:"0".repeat(32)}]})).toThrow("invalid_trace");
  expect(() => normalizeBatch({...batch,events:[{...event,metrics:{malicious:42}}]})).toThrow("invalid_fields");
  expect(normalizeBatch({...batch,events:[{...event,metrics:{cpu_usage:92}}]}).events[0].metrics).toEqual({cpu_usage:92});
});

it("signs stable alert retries and rejects insecure remote targets and non-2xx responses", async () => {
  const secret = randomBytes(32).toString("hex");
  expect(() => alertDestination("http://example.com", secret)).toThrow();
  expect(() => alertDestination("https://example.com", "weak")).toThrow();
  const dest = alertDestination("https://example.com/alerts", secret);
  const transport = vi.fn().mockResolvedValueOnce(new Response(null,{status:503}))
    .mockResolvedValueOnce(new Response(null,{status:204}));
  vi.stubGlobal("fetch", transport);
  try {
    const payload = { id:"event-1", service:"checkout" };
    await expect(deliver(dest, payload.id, payload)).rejects.toThrow("delivery_failed");
    await deliver(dest, payload.id, payload);
    for (const [,opts] of transport.mock.calls) {
      expect(opts.redirect).toBe("error");
      expect(opts.headers["Idempotency-Key"]).toBe(payload.id);
      expect(opts.headers["X-LogPulse-Signature"]).toBe(createHmac("sha256", secret)
        .update(opts.headers["X-LogPulse-Timestamp"] + "." + JSON.stringify(payload)).digest("hex"));
    }
  } finally { vi.unstubAllGlobals(); }
});

it("maps Pino and Winston with stable retry identity and discards unrelated fields", () => {
  const now = Date.now();
  const rows = [{ time: now, level: 50, msg: "timeout", orgId: "foreign", password: "discard" },
    {timestamp: new Date(now).toISOString(), level: "warn", message: "retry"}];
  const batch = shipperLogs(rows);
  expect(shipperLogs(rows).batchId).toBe(batch.batchId);
  expect(batch.events).toEqual([
    {timestamp: new Date(now).toISOString(), severity:"error", message:"timeout"},
    {timestamp: new Date(now).toISOString(), severity:"warn", message:"retry"},
  ]);
  expect(() => shipperLogs({time: now, level: 99, msg:"bad"})).toThrow();
});

it("correlates failing spans across services and ranks the deepest failure", {timeout:30000}, () => {
  const start = Math.floor(Date.now()/60000)*60000 - 120*60000;
  const expiry = Date.now() + 60000;
  const normal = otlpLogs(logs(start,19,false)).events;
  const make = (child: boolean) => otlpLogs(logs(start+95*60000,4,true)).events.map((e,i) => ({
    ...e, traceId: (i+1).toString(16).padStart(32,"0"),
    spanId: (child ? "b" : "a").repeat(16), parentSpanId: child ? "a".repeat(16) : undefined,
  }));
  const db = analyzeStream("db", [], [...normal,...make(true)], expiry);
  const app = analyzeStream("checkout", [], [...normal,...make(false)], expiry, undefined,
    [{service:"db",history:db.samples}]);
  expect(app.summary.topology.edges).toContainEqual(expect.objectContaining({from:"checkout",to:"db",support:40}));
  const result = app.incidents[0];
  expect(result.incident.affectedServices.sort()).toEqual(["checkout","db"]);
  expect(result.incident.hypotheses[0].service).toBe("db");
  expect(result.traceEvidence[0].summary).toContain("40 of 40");
  expect(app.samples).toHaveLength(230);
});

it("handles mixed OTLP metrics, converts units and bounds gzip expansion", async () => {
  const { readOtlp } = await import("./otlp");
  const { gzipSync } = await import("node:zlib");
  const timeUnixNano = String(Date.now()) + "000000";
  const metrics = [
    { name:"http.server.request.duration", unit:"s", histogram:{dataPoints:[{timeUnixNano,sum:0.5,count:"2"}]} },
    { name:"process.cpu.utilization", unit:"1", gauge:{dataPoints:[{timeUnixNano,asDouble:0.3}]} },
    { name:"unknown", sum:{dataPoints:[{timeUnixNano,asInt:"4"}]} },
  ];
  const request = (body:string) => new Request("http://localhost/api/v1/metrics", {
    method:"POST", headers:{"Content-Type":"application/json","Content-Encoding":"gzip"},
    body:new Uint8Array(gzipSync(body)),
  });
  const input = {resourceMetrics:[{scopeMetrics:[{metrics}]}]};
  const result = await readOtlp(request(JSON.stringify(input)), "metrics");
  expect(result.batch.events.map(e => e.metrics)).toEqual([{response_time:250},{cpu_usage:30}]);
  expect((await result.response.json()).partialSuccess.rejectedDataPoints).toBe("1");
  await expect(readOtlp(request(" ".repeat(300000)), "metrics")).rejects.toMatchObject({status:413});
  await expect(readOtlp(new Request("http://localhost",{method:"POST",headers:{"content-type":"application/x-protobuf"},
    body:Uint8Array.of(255)}),"traces")).rejects.toMatchObject({status:400});
});
