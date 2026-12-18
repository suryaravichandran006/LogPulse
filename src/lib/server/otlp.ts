import { gunzipSync } from "node:zlib";
import { Root } from "protobufjs/light";
import { METRIC_NAMES } from "@/lib/engine/types";
import { normalizeSeverity } from "@/lib/engine/ingest";
import { identifiedBatch } from "./shipper";
import { MAX_TELEMETRY_BYTES, telemetryBytes, TelemetryError } from "./telemetry";
// Generated with protobufjs Root.loadSync(...).toJSON() from the three collector
// services in open-telemetry/opentelemetry-proto v1.5.0 (Apache-2.0).
import descriptor from "./proto/otlp.json";

const root = Root.fromJSON(descriptor);
export type Signal = "logs" | "traces" | "metrics";
const envelopes = {
  logs: ["logs", "Logs", "logRecords"],
  traces: ["trace", "Spans", "spans"],
  metrics: ["metrics", "Metrics", "metrics"],
} as const;
type Row = Record<string, unknown>;
function invalid(): never { throw new TelemetryError(400, "invalid_otlp"); }
function list(value: unknown) { return Array.isArray(value) ? value as unknown[] : invalid(); }
function object(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : invalid();
}
function nanos(value: unknown) {
  if (typeof value !== "string" || !/^\d{16,19}$/.test(value)) invalid();
  return BigInt(value);
}
function time(value: unknown) { return new Date(Number(nanos(value) / BigInt(1000000))).toISOString(); }
function id(value: unknown) {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex") || undefined;
  return value === "" ? undefined : value;
}
function log(row: Row) {
  const n = row.severityNumber ?? 0;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 24) invalid();
  const severity = n === 0 ? normalizeSeverity(typeof row.severityText === "string" ? row.severityText : "info")
    : n <= 8 ? "debug" : normalizeSeverity(n);
  return {
    timestamp: time(row.timeUnixNano && row.timeUnixNano !== "0" ? row.timeUnixNano : row.observedTimeUnixNano),
    message: object(row.body).stringValue, severity, traceId: id(row.traceId), spanId: id(row.spanId),
  };
}
function span(row: Row) {
  if (!id(row.traceId) || !id(row.spanId)) invalid();
  const durationMs = Number(nanos(row.endTimeUnixNano) - nanos(row.startTimeUnixNano)) / 1e6;
  const code = row.status ? object(row.status).code ?? 0 : 0;
  if (code !== 0 && code !== 1 && code !== 2) invalid();
  return {
    timestamp: time(row.endTimeUnixNano), severity: code === 2 ? "error" : "info",
    signal: "span", message: row.name, durationMs, traceId: id(row.traceId),
    spanId: id(row.spanId), parentSpanId: id(row.parentSpanId),
  };
}
const aliases = new Map([
  ["system.cpu.utilization","cpu_usage"], ["process.cpu.utilization","cpu_usage"],
  ["system.memory.utilization","memory_usage"], ["system.filesystem.utilization","disk_usage"],
  ["http.server.request.duration","response_time"], ["http.client.request.duration","response_time"],
  ["http.server.duration","response_time"], ["db.client.operation.duration","response_time"],
  ["messaging.queue.depth","queue_depth"],
]);
function metric(row: Row, add: (event: object) => void) {
  if (typeof row.name !== "string") invalid();
  const name = aliases.get(row.name) ?? row.name;
  const kinds = ["gauge","sum","histogram","exponentialHistogram","summary"].filter(k => row[k] !== undefined);
  if (kinds.length !== 1) invalid();
  const kind = kinds[0];
  const points = list(object(row[kind]).dataPoints);
  if (!METRIC_NAMES.some(key => key === name)) return points.length;
  for (const raw of points) {
    const p = object(raw);
    let value: number;
    if (kind === "gauge" || kind === "sum") {
      if (typeof p.asDouble === "number") value = p.asDouble;
      else if (typeof p.asInt === "string" && /^-?\d+$/.test(p.asInt)) value = Number(p.asInt);
      else invalid();
    } else {
      if (typeof p.sum !== "number" || !Number.isSafeInteger(Number(p.count)) || Number(p.count) <= 0) invalid();
      value = p.sum / Number(p.count);
    }
    if (name === "response_time" && row.unit === "s") value *= 1000;
    if (row.name.endsWith(".utilization") && row.unit !== "%") value *= 100;
    add({ timestamp: time(p.timeUnixNano), message: name, severity: "info", signal: "metric", metrics: { [name]: value } });
  }
  return 0;
}

export function convertOtlp(input: unknown, signal: Signal) {
  const events: object[] = [];
  let rejected = 0;
  const add = (event: object) => {
    if (events.length >= 200) throw new TelemetryError(413, "too_many_records");
    events.push(event);
  };
  const [,suffix,items] = envelopes[signal];
  for (const resource of list(object(input)["resource" + suffix])) {
    for (const scope of list(object(resource)["scope" + suffix])) {
      for (const item of list(object(scope)[items])) {
        const row = object(item);
        if (signal === "metrics") rejected += metric(row, add);
        else add(signal === "logs" ? log(row) : span(row));
      }
    }
  }
  if (rejected && !events.length) throw new TelemetryError(400, "unsupported_metric");
  return { batch: identifiedBatch(input, events), rejected };
}

export function otlpLogs(input: unknown) { return convertOtlp(input, "logs").batch; }

export async function readOtlp(req: Request, signal: Signal) {
  const type = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const encoding = req.headers.get("content-encoding") ?? "identity";
  if (!["application/json","application/x-protobuf"].includes(type ?? "") || !["gzip","identity"].includes(encoding))
    throw new TelemetryError(415, "unsupported_otlp_encoding");
  let bytes = await telemetryBytes(req);
  try {
    if (encoding === "gzip") bytes = gunzipSync(bytes, { maxOutputLength: MAX_TELEMETRY_BYTES });
    const binary = type === "application/x-protobuf";
    const [ns] = envelopes[signal];
    const service = ns[0].toUpperCase() + ns.slice(1);
    const schema = root.lookupType("opentelemetry.proto.collector." + ns + ".v1.Export" + service + "ServiceRequest");
    const input = binary ? schema.toObject(schema.decode(bytes), { longs: String })
      : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const { batch, rejected } = convertOtlp(input, signal);
    const result = rejected
      ? { partialSuccess: { rejectedDataPoints: String(rejected), errorMessage: "Unsupported metric name" } }
      : {};
    const responseType = root.lookupType("opentelemetry.proto.collector." + ns + ".v1.Export" + service + "ServiceResponse");
    const response = binary
      ? new Response(new Uint8Array(responseType.encode(responseType.fromObject(result)).finish()),
        { headers: { "Content-Type": "application/x-protobuf", "Cache-Control": "no-store" } })
      : Response.json(result, { headers: { "Cache-Control": "no-store" } });
    return { batch, response };
  } catch (error) {
    if (error instanceof TelemetryError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new TelemetryError(413,"body_too_large");
    invalid();
  }
}
