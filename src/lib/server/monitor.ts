import { createHmac } from "node:crypto";
import { answerQuestion } from "@/lib/engine/advisor";
import { defaultConfig, validateConfig } from "@/lib/engine/config";
import { ingestParsed } from "@/lib/engine/ingest";
import { analyzeAt, buildContext } from "@/lib/engine/orchestrator";
import { digestTelemetry, type normalizeBatch } from "./telemetry";

type Event = ReturnType<typeof normalizeBatch>["events"][number];
export type Sample = Event & { expiry: number };

// Keep a deterministic sample per event-time window. A high-volume minute
// must not evict the entire training period. Always retain the newest event.
export function rollingSamples(history: Sample[], incoming: Event[], expiry: number, windowMinutes: number, baselineMinutes: number) {
  const unique = new Map<string, Sample>();
  const now = Date.now();
  for (const sample of [...history, ...incoming.map(e => ({ ...e, expiry }))]) {
    if (sample.expiry <= now) continue;
    const key = digestTelemetry(JSON.stringify([sample.timestamp, sample.severity, sample.message, sample.traceId, sample.spanId, sample.metrics]));
    if (!unique.has(key)) unique.set(key, sample);
  }
  const sorted = [...unique].sort((a,b) => a[1].timestamp.localeCompare(b[1].timestamp));
  if (!sorted.length) throw new Error("empty_stream");
  const newest = sorted[sorted.length - 1][1];
  const span = Math.max(240, baselineMinutes * 2);
  const cutoff = Date.parse(newest.timestamp) - span * 60000;
  const capacity = Math.floor(6000 / (Math.ceil(span / windowMinutes) + 1));
  const buckets = new Map<number, [string, Sample][]>();
  for (const pair of sorted) {
    const time = Date.parse(pair[1].timestamp);
    if (time < cutoff) continue;
    const key = Math.floor(time / (windowMinutes * 60000));
    const bucket = buckets.get(key) ?? [];
    bucket.push(pair);
    buckets.set(key, bucket);
  }
  const samples: Sample[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.length > capacity) {
      bucket.sort(([a], [b]) => a.localeCompare(b));
      const keepNewest = bucket.slice(capacity).some(([,s]) => s === newest);
      bucket.length = capacity;
      if (keepNewest) bucket[capacity - 1][1] = newest;
    }
    samples.push(...bucket.map(([,sample]) => sample));
  }
  return samples.sort((a,b) => a.timestamp.localeCompare(b.timestamp));
}

// Recompute only the changed service. Keep a bounded rolling baseline, including
// out-of-order arrivals. An identical replay cannot displace earlier samples.
export function analyzeStream(service: string, history: Sample[], incoming: Event[], expiry: number, settings?: unknown, peers: {service: string; history: Sample[]}[] = []) {
  const { config, errors } = validateConfig(settings, { ...defaultConfig(), services: {}, dependencies: [] });
  if (errors.length) throw new Error("invalid_monitor_settings");
  const samples = rollingSamples(history, incoming, expiry, config.windowMinutes, config.baselineMinutes);
  const watermark = samples[samples.length - 1].timestamp;
  const id = "live-" + service;
  // Peer data participates in this analysis only. Never copy it into the
  // changed service's checkpoint or advance that service's watermark.
  const end = Date.parse(watermark);
  const now = Date.now();
  const start = end - Math.max(240, config.baselineMinutes * 2) * 60000;
  const records = [{ service, history: samples }, ...peers].flatMap(stream =>
    stream.history.filter(e => e.expiry > now && Date.parse(e.timestamp) >= start && Date.parse(e.timestamp) <= end)
      .map(e => ({
        timestamp: e.timestamp, service_name: stream.service, message: e.message, severity: e.severity,
        trace_id: e.traceId, span_id: e.spanId, parent_span_id: e.parentSpanId, duration_ms: e.durationMs,
        event_type: e.signal === "metric" ? "metric" : undefined, ...e.metrics,
      }))).map((raw, i) => ({ line: i + 1, rawText: "", raw }));
  const input = ingestParsed({ records, totalLines: records.length, format: "telemetry", rejected: [] },
    { datasetId: id, redaction: config.redaction });
  if (!input.events.length) throw new Error("unusable_stream");
  const result = analyzeAt(buildContext({
    ...input, dataset: { id, name: service, kind: "upload", synthetic: false, description: "Live telemetry",
      eventCount: input.events.length, start: input.events[0].timestamp, end: Date.parse(watermark) },
  }, config), null);
  if (result.run.status !== "completed") throw new Error("partial_analysis");
  const summary = { run: result.run, stages: result.agents.map(a => a.agent), system: result.system,
    baselineReady: result.baselineReady, samples: samples.length, topology: result.topology, analyzedEvents: input.events.length };
  const incidents = result.incidents.filter(i => i.active && i.severity !== "info" && i.affectedServices.includes(service)).map(incident => ({
    incident,
    traceEvidence: Object.values(result.evidence).filter(e => e.kind === "trace" && e.id.includes(incident.id)),
    recommendations: result.recommendations.filter(r => incident.recommendationIds.includes(r.id)),
    advice: answerQuestion("What should the on-call engineer investigate first?", result, { incidentId: incident.id }),
  }));
  return { samples, summary, watermark, incidents };
}

export function alertDestination(address: string, secret: string) {
  const url = new URL(address);
  if (url.username || url.password || secret.length < 32 ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))) {
    throw new Error("invalid_alert_configuration");
  }
  return { url, secret };
}

export async function deliver(destination: ReturnType<typeof alertDestination>, id: string, payload: object) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", destination.secret).update(timestamp + "." + body).digest("hex");
  const response = await fetch(destination.url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000), body,
    headers: { "Content-Type": "application/json", "Idempotency-Key": id,
      "X-LogPulse-Timestamp": timestamp, "X-LogPulse-Signature": signature },
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error("delivery_failed");
}
