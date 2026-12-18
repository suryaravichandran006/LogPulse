import { digestTelemetry, normalizeBatch, TelemetryError } from "./telemetry";

export function identifiedBatch(input: unknown, events: unknown[]) {
  // Preserve source precision (including OTLP nanoseconds) in the retry identity.
  const hash = digestTelemetry(JSON.stringify(input));
  const batchId = [hash.slice(0,8), hash.slice(8,12), "8"+hash.slice(13,16), "a"+hash.slice(17,20), hash.slice(20,32)].join("-");
  return normalizeBatch({ batchId, events });
}

// JSON output from Pino and Winston, e.g. forwarded by Fluent Bit's HTTP
// output with Format json. Discard all unmapped fields before persistence.
export function shipperLogs(input: unknown) {
  const records = Array.isArray(input) ? input : [input];
  if (records.length > 200) throw new TelemetryError(400, "invalid_batch");
  const events = records.map(row => {
    if (!row || typeof row !== "object") throw new TelemetryError(400, "invalid_log");
    const time = row.time ?? row.timestamp;
    const severity = typeof row.level === "number"
      ? new Map([[10,"debug"],[20,"debug"],[30,"info"],[40,"warn"],[50,"error"],[60,"fatal"]]).get(row.level)
      : row.level;
    return {
      timestamp: typeof time === "number" && Number.isSafeInteger(time) && time >= 0 && time <= 8640000000000000
        ? new Date(time).toISOString() : time,
      severity, message: row.msg ?? row.message, traceId: row.traceId, metrics: row.metrics,
    };
  });
  return identifiedBatch(input, events);
}
