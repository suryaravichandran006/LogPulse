import { normalizeSeverity } from "@/lib/engine/ingest";
import { identifiedBatch } from "./shipper";
import { TelemetryError } from "./telemetry";

function invalid(): never { throw new TelemetryError(400, "invalid_otlp_logs"); }
function list(value: unknown) { return Array.isArray(value) ? value as unknown[] : invalid(); }
function object(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : invalid();
}

// OTLP/HTTP JSON logs. Resource attributes cannot override the credential scope.
export function otlpLogs(input: unknown) {
  const events = [];
  for (const resource of list(object(input).resourceLogs)) {
    for (const scope of list(object(resource).scopeLogs)) {
      for (const item of list(object(scope).logRecords)) {
        const row = object(item);
        const nanos = row.timeUnixNano || row.observedTimeUnixNano;
        if (typeof nanos !== "string" || !/^\d{16,19}$/.test(nanos)) invalid();
        const n = row.severityNumber ?? 0;
        if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 24) invalid();
        const severity = n === 0 ? normalizeSeverity(typeof row.severityText === "string" ? row.severityText : "info")
          : n <= 8 ? "debug" : normalizeSeverity(n);
        events.push({
          timestamp: new Date(Number(nanos.slice(0, -6))).toISOString(),
          message: object(row.body).stringValue, severity, traceId: row.traceId,
        });
        if (events.length > 200) invalid();
      }
    }
  }
  return identifiedBatch(input, events);
}
