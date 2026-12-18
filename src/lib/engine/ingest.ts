import { METRIC_NAMES } from "./types";
import type { AttrValue, EventType, IngestionReport, LogEvent, LogSeverity, LogTemplate, MetricName, RejectedRecord } from "./types";
import { compileRedactor, redact, redactAttrs, redactUnknown, type RedactionOptions } from "./redact";
import { shortHash } from "./util";

export class IngestError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

export const LIMITS = { maxBytes: 10 * 1024 * 1024, maxLines: 200_000, maxRejectedSample: 200 };

export type CanonicalField =
  | "timestamp" | "service_name" | "severity" | "message" | "component" | "host" | "instance_id" | "environment"
  | "trace_id" | "span_id" | "request_id" | "deployment_version" | "region" | "duration_ms" | "status_code" | "error_code" | "event_type";

export const CANONICAL_FIELDS: CanonicalField[] = [
  "timestamp", "service_name", "severity", "message", "component", "host", "instance_id", "environment", "trace_id",
  "span_id", "request_id", "deployment_version", "region", "duration_ms", "status_code", "error_code", "event_type",
];

const norm = (k: string) => k.toLowerCase().replace(/[_\-\s]/g, "");

const FIELD_ALIASES: Record<CanonicalField, string[]> = {
  timestamp: ["timestamp", "@timestamp", "time", "ts", "datetime", "date", "eventtime", "timeunixnano", "logtime", "asctime", "occurredat"],
  service_name: ["service", "servicename", "service.name", "resource.service.name", "resource.attributes.service.name", "app", "application", "program", "logger", "container", "kubernetes.container_name", "source"],
  severity: ["severity", "level", "loglevel", "lvl", "severitytext", "severitynumber", "priority", "levelname"],
  message: ["message", "msg", "log", "text", "body", "content", "description", "raw", "event"],
  component: ["component", "module", "subsystem", "category"],
  host: ["host", "hostname", "node", "host.name", "machine"],
  instance_id: ["instanceid", "instance", "pod", "containerid"],
  environment: ["env", "environment", "deployment.environment"],
  trace_id: ["traceid", "trace.id", "trace", "dd.trace_id", "xtraceid"],
  span_id: ["spanid", "span.id", "span"],
  request_id: ["requestid", "reqid", "correlationid", "xrequestid"],
  deployment_version: ["version", "deploymentversion", "appversion", "service.version", "release"],
  region: ["region", "cloud.region", "zone", "availabilityzone"],
  duration_ms: ["durationms", "duration", "latency", "latencyms", "elapsedms", "elapsed", "responsetimems", "took", "tookms"],
  status_code: ["statuscode", "status", "httpstatus", "http.status_code", "responsecode", "code"],
  error_code: ["errorcode", "errcode", "error.code", "exceptioncode"],
  event_type: ["eventtype", "kind", "type", "eventkind"],
};

const METRIC_ALIASES: Record<MetricName, string[]> = {
  cpu_usage: ["cpuusage", "cpu", "cpupercent", "cpuutil", "cpuutilization"],
  memory_usage: ["memoryusage", "mem", "memory", "mempercent", "memorypercent", "memutil"],
  disk_usage: ["diskusage", "disk", "diskpercent", "diskutil"],
  disk_io: ["diskio", "iops", "diskiops"],
  network_latency: ["networklatency", "netlatency", "rtt"],
  request_rate: ["requestrate", "rps", "reqrate", "requestspersec", "qps"],
  error_rate: ["errorrate", "errrate", "errorratio"],
  response_time: ["responsetime", "responsetimems", "resptime", "p50latency", "meanlatency"],
  queue_depth: ["queuedepth", "queuelength", "backlog", "queuesize"],
  connection_pool_usage: ["connectionpoolusage", "poolusage", "dbpoolusage", "connpoolusage"],
  restart_count: ["restartcount", "restarts"],
  throughput: ["throughput", "tps", "opspersec"],
  gc_pause_ms: ["gcpausems", "gcpause", "gctime"],
};

export type Mapping = Partial<Record<CanonicalField | MetricName, string>>;

// ----------------------------------------------------------------- timestamps

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function tzOffsetMs(tz: string | undefined): number {
  if (!tz || tz === "Z" || tz === "z") return 0;
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(tz);
  if (!m) return 0;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60000;
}

export interface TsOptions {
  defaultYear?: number;
}

export function parseTimestamp(v: unknown, opts: TsOptions = {}): { ms: number; assumedUtc: boolean } | null {
  if (v == null) return null;
  let s: string | number = typeof v === "string" ? v.trim() : (v as number);
  if (s === "") return null;
  if (typeof s === "number" || (typeof s === "string" && /^\d{9,19}(\.\d+)?$/.test(s))) {
    const n = Number(s);
    if (!Number.isFinite(n)) return null;
    let ms: number;
    if (n >= 1e17) ms = n / 1e6;
    else if (n >= 1e14) ms = n / 1e3;
    else if (n >= 1e11) ms = n;
    else ms = n * 1000;
    return ms > 6e11 && ms < 4.2e12 ? { ms: Math.round(ms), assumedUtc: false } : null;
  }
  s = String(s);
  let m = /^(\d{4})[-/](\d{2})[-/](\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (m) {
    const frac = m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0;
    const base = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], frac);
    return { ms: base - tzOffsetMs(m[8]), assumedUtc: !m[8] };
  }
  m = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})\.(\d{2})\.(\d{2})(?:\.(\d+))?$/.exec(s); // BGL
  if (m) return { ms: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0), assumedUtc: true };
  m = /^(\d{2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})\s*([+-]\d{4})?$/.exec(s); // Apache
  if (m && MONTHS[m[2].toLowerCase()] !== undefined) return { ms: Date.UTC(+m[3], MONTHS[m[2].toLowerCase()], +m[1], +m[4], +m[5], +m[6]) - tzOffsetMs(m[7]), assumedUtc: !m[7] };
  m = /^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})$/.exec(s); // syslog
  if (m && MONTHS[m[1].toLowerCase()] !== undefined) return { ms: Date.UTC(opts.defaultYear ?? new Date().getUTCFullYear(), MONTHS[m[1].toLowerCase()], +m[2], +m[3], +m[4], +m[5]), assumedUtc: true };
  m = /^(\d{2})(\d{2})(\d{2})\s(\d{2})(\d{2})(\d{2})$/.exec(s); // HDFS yymmdd HHMMSS
  if (m) return { ms: Date.UTC(2000 + +m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]), assumedUtc: true };
  const p = Date.parse(s);
  if (Number.isNaN(p)) return null;
  const y = new Date(p).getUTCFullYear();
  return y >= 1990 && y <= 2100 ? { ms: p, assumedUtc: true } : null;
}

// ----------------------------------------------------------------- severity

export function normalizeSeverity(v: unknown): LogSeverity {
  if (v == null || v === "") return "unknown";
  if (typeof v === "number" || /^\d+$/.test(String(v))) {
    const n = Number(v);
    if (n > 8) return n <= 12 ? "info" : n <= 16 ? "warn" : n <= 20 ? "error" : "fatal";
    if (n <= 2) return "fatal";
    if (n === 3) return "error";
    if (n === 4) return "warn";
    if (n <= 6) return "info";
    return "debug";
  }
  const s = String(v).toLowerCase().trim();
  if (/^(trace|debug|dbg|verbose|fine)/.test(s)) return "debug";
  if (/^(info|notice|information|ok)/.test(s)) return "info";
  if (/^(warn|warning)/.test(s)) return "warn";
  if (/^(err|error|severe)/.test(s)) return "error";
  if (/^(fatal|crit|alert|emerg|panic)/.test(s)) return "fatal";
  return "unknown";
}

// ----------------------------------------------------------------- templates & classification

export function toTemplate(msg: string): string {
  return msg
    .replace(/\[REDACTED[A-Z_]*\]/g, "<R>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<*>")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "<*>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<*>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<*>")
    .replace(/\b\d+(?:\.\d+)?/g, "<*>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

export function classifyEvent(message: string, severity: LogSeverity, explicit: string | null, hasMetrics: boolean, statusCode: number | null): EventType {
  const e = explicit?.toLowerCase();
  if (e === "metric" || e === "metrics") return "metric";
  if (e === "deployment" || e === "deploy") return "deployment";
  if (!message && hasMetrics) return "metric";
  if (/\b(deployment|deployed|rollout|rolled out|rollback|rolling back)\b/i.test(message) && severity !== "error" && severity !== "fatal") return "deployment";
  if (/\b(restart(ed|ing)?|oomkilled|oom-killed|killed process|crash(ed)?|segfault|container terminated)\b/i.test(message)) return "restart";
  if (/\b(retry(ing)?|retried)\b|\battempt \d+\s*\/\s*\d+/i.test(message)) return "retry";
  if (/\bupstream\b|\bdownstream\b/i.test(message) && (severity === "warn" || severity === "error" || severity === "fatal")) return "upstream_error";
  if (/time(d)?[ -]?out|deadline exceeded/i.test(message)) return "timeout";
  if (severity === "error" || severity === "fatal" || (statusCode != null && statusCode >= 500)) return "error";
  if (statusCode != null || /\b(GET|POST|PUT|DELETE|PATCH)\b/.test(message)) return "request";
  return "log";
}

// ----------------------------------------------------------------- raw record parsing

type Raw = Record<string, unknown>;

function flatten(o: unknown, prefix = "", depth = 0, out: Raw = {}): Raw {
  if (o && typeof o === "object" && !Array.isArray(o) && depth < 4) {
    for (const [k, v] of Object.entries(o as Raw)) flatten(v, prefix ? `${prefix}.${k}` : k, depth + 1, out);
  } else if (prefix) out[prefix] = Array.isArray(o) ? JSON.stringify(o) : o;
  return out;
}

function splitCsvLine(line: string, d: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === d) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

const TS_PREFIXES: RegExp[] = [
  /^\s*(\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?\s*(?:Z|[+-]\d{2}:?\d{2})?)/,
  /^\s*(\d{4}-\d{2}-\d{2}-\d{2}\.\d{2}\.\d{2}(?:\.\d+)?)/,
  /^\s*([A-Za-z]{3}\s+\d{1,2}\s\d{2}:\d{2}:\d{2})/,
  /^\s*(\d{6}\s\d{6})(?=\s)/,
  /^\s*(\d{10,13})(?=\s)/,
];
const LEVEL_RE = /\b(TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|ERR|FATAL|CRITICAL|CRIT|SEVERE)\b/i;

function parseKeyValues(msg: string): Record<string, AttrValue> {
  const out: Record<string, AttrValue> = {};
  const re = /\b([A-Za-z_][\w.]{0,40})=("[^"]{0,200}"|[^\s,;]{1,200})/g;
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(msg)) && n < 24) {
    const raw = m[2].replace(/^"|"$/g, "");
    out[m[1]] = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
    n++;
  }
  return out;
}

function parseTextLine(line: string, format: string, filename: string): Raw | null {
  if (format === "bgl") {
    // BGL: <label> <epoch> <date> <node> <YYYY-MM-DD-HH.MM.SS.micros> <node2> <type> <component> <level> <message>
    // Ground-truth <label> (col 1) is intentionally excluded from raw event fields to prevent label leakage.
    const m = /^(\S+)\s+(\d{9,12})\s+(\d{4}\.\d{2}\.\d{2})\s+(\S+)\s+(\d{4}-\d{2}-\d{2}-\d{2}\.\d{2}\.\d{2}(?:\.\d+)?)\s+(\S+)\s+(\S+)\s+(\S+)\s+(TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|ERR|FATAL|CRITICAL|CRIT|SEVERE)\s+(.*)$/i.exec(line);
    if (!m) return null;
    return {
      timestamp: m[5],
      host: m[4],
      service: m[8].toLowerCase(),
      component: m[7],
      severity: m[9],
      message: m[10],
    };
  }
  if (format === "hdfs") {
    // HDFS: <yymmdd> <HHMMSS> <pid> <LEVEL> <component>: <message>
    const m = /^(\d{6}\s+\d{6})\s+(\d+)\s+(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\s+([^:\s]+):\s*(.*)$/i.exec(line);
    if (!m) return null;
    const blk = /\b(blk_-?\d+)\b/.exec(m[5]);
    const comp = m[4];
    const svc = comp.includes("DataNode") ? "hdfs-datanode" : comp.includes("NameNode") || comp.includes("FSNamesystem") ? "hdfs-namenode" : comp.split(".")[1]?.toLowerCase() ?? comp.toLowerCase();
    return {
      timestamp: m[1],
      pid: m[2],
      severity: m[3],
      service: svc,
      component: comp,
      trace_id: blk ? blk[1] : null,
      message: m[5],
    };
  }
  if (format === "openstack") {
    // OpenStack: <logfile> <YYYY-MM-DD HH:MM:SS.mmm> <pid> <LEVEL> <component> [<req>] <message>
    const m = /^(\S+\.log\S*)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+(\d+)\s+(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|CRITICAL)\s+(\S+)\s+(?:\[([^\]]*)\]\s+)?(.*)$/i.exec(line);
    if (!m) return null;
    const reqMatch = /\b(req-[0-9a-f-]+)\b/i.exec(m[6] ?? "");
    const statusMatch = /\bstatus:\s*(\d{3})\b/i.exec(m[7]);
    const timeMatch = /\btime:\s*(\d+(?:\.\d+)?)\b/i.exec(m[7]);
    const tookMatch = /\bTook\s+(\d+(?:\.\d+)?)\s+seconds\s+to\s+(?:spawn|build)\b/i.exec(m[7]);
    const instMatch = /\[instance:\s*([0-9a-f-]{8,})\]/i.exec(m[7]);
    const svcMatch = /^(nova-[a-z-]+|neutron-[a-z-]+|cinder-[a-z-]+|glance-[a-z-]+|keystone[a-z-]*)/i.exec(m[1]);
    const durMs = timeMatch
      ? Math.round(Number(timeMatch[1]) * 1000)
      : tookMatch
        ? Math.round(Number(tookMatch[1]) * 1000)
        : null;
    return {
      timestamp: m[2],
      pid: m[3],
      severity: m[4],
      service: svcMatch ? svcMatch[1].toLowerCase() : m[5].split(".")[0].toLowerCase(),
      component: m[5],
      instance_id: instMatch ? instMatch[1] : null,
      trace_id: reqMatch ? reqMatch[1] : null,
      status_code: statusMatch ? Number(statusMatch[1]) : null,
      duration_ms: durMs,
      response_time: durMs,
      message: m[7],
    };
  }
  if (format === "apache") {
    const m = /^(\S+) \S+ (\S+) \[([^\]]+)\] "(\S+) (\S+)[^"]*" (\d{3}) (\S+)/.exec(line);
    if (!m) return null;
    const status = Number(m[6]);
    return { timestamp: m[3], host: m[1], service: filename.replace(/\.\w+$/, "") || "apache", message: `${m[4]} ${m[5]} -> ${status}`, status_code: status, severity: status >= 500 ? "error" : status >= 400 ? "warn" : "info", bytes: m[7] === "-" ? null : Number(m[7]) };
  }
  if (format === "syslog") {
    const m = /^(?:<\d+>)?([A-Z][a-z]{2}\s+\d{1,2}\s\d{2}:\d{2}:\d{2})\s+(\S+)\s+([\w\-./]+?)(?:\[(\d+)\])?:\s*(.*)$/.exec(line);
    if (m) return { timestamp: m[1], host: m[2], service: m[3], pid: m[4] ?? null, message: m[5] };
  }
  for (const re of TS_PREFIXES) {
    const m = re.exec(line);
    if (!m) continue;
    let rest = line.slice(m[0].length).trim();
    const sev = LEVEL_RE.exec(rest.slice(0, 60));
    let severity: string | null = null;
    if (sev) {
      severity = sev[1];
      rest = (rest.slice(0, sev.index) + " " + rest.slice(sev.index + sev[0].length)).trim().replace(/^[\[\]:\-\s]+/, "");
    }
    let service: string | null = null;
    const b = /^\[([^\]]{1,60})\]\s*/.exec(rest) ?? /^([\w.\-$/]{2,60}):\s+/.exec(rest);
    if (b) {
      service = b[1];
      rest = rest.slice(b[0].length);
    }
    return { timestamp: m[1], severity, service, message: rest };
  }
  return null;
}

export interface ParsedInput {
  format: string;
  delimiter?: string;
  records: { line: number; raw: Raw; rawText: string }[];
  rejected: RejectedRecord[];
  totalLines: number;
}

export function detectAndParse(text: string, filename = "upload"): ParsedInput {
  if (text.length > LIMITS.maxBytes) throw new IngestError(`File too large: ${(text.length / 1048576).toFixed(1)} MB exceeds ${LIMITS.maxBytes / 1048576} MB limit`, 413);
  const clean = text.replace(/^\uFEFF/, "");
  if (clean.includes("\u0000")) throw new IngestError("Binary content detected; only text-based log formats are supported");
  const trimmed = clean.trim();
  if (!trimmed) throw new IngestError("File is empty");
  const rejected: RejectedRecord[] = [];
  const records: ParsedInput["records"] = [];
  const reject = (line: number, reason: string, raw: string) => {
    if (rejected.length < LIMITS.maxRejectedSample) {
      const safeRaw = redact(raw.slice(0, 300), { emails: true, customPatterns: [] }).text;
      rejected.push({ line, reason, raw: safeRaw });
    } else {
      rejected.push({ line, reason, raw: "" });
    }
  };

  // JSON document (array or wrapper object)
  if (trimmed.startsWith("[") || (trimmed.startsWith("{") && !trimmed.includes("\n{") && trimmed.endsWith("}"))) {
    try {
      const doc = JSON.parse(trimmed);
      let arr: unknown[] | null = Array.isArray(doc) ? doc : null;
      if (!arr && doc && typeof doc === "object") {
        const arrays = Object.values(doc).filter((v) => Array.isArray(v) && v.length && typeof v[0] === "object") as unknown[][];
        arr = arrays[0] ?? [doc];
      }
      if (arr) {
        if (arr.length > LIMITS.maxLines) throw new IngestError(`Too many records (${arr.length}); limit is ${LIMITS.maxLines}`, 413);
        arr.forEach((o, i) => {
          if (o && typeof o === "object" && !Array.isArray(o)) records.push({ line: i + 1, raw: flatten(o), rawText: "" });
          else reject(i + 1, "record is not a JSON object", String(o));
        });
        return { format: "json", records, rejected, totalLines: arr.length };
      }
    } catch (e) {
      if (e instanceof IngestError) throw e;
      /* fall through to line-based formats */
    }
  }

  const lines = clean.split(/\r?\n/);
  if (lines.length > LIMITS.maxLines) throw new IngestError(`Too many lines (${lines.length}); limit is ${LIMITS.maxLines}`, 413);
  const sample = lines.filter((l) => l.trim()).slice(0, 20);

  // JSON lines
  const jsonOk = sample.filter((l) => {
    try {
      const o = JSON.parse(l);
      return o && typeof o === "object";
    } catch {
      return false;
    }
  }).length;
  if (jsonOk >= Math.max(1, Math.ceil(sample.length * 0.6))) {
    lines.forEach((l, i) => {
      if (!l.trim()) return;
      try {
        const o = JSON.parse(l);
        if (o && typeof o === "object" && !Array.isArray(o)) records.push({ line: i + 1, raw: flatten(o), rawText: "" });
        else reject(i + 1, "line is valid JSON but not an object", l);
      } catch {
        reject(i + 1, "invalid JSON", l);
      }
    });
    return { format: "jsonl", records, rejected, totalLines: lines.length };
  }

  // CSV / TSV / delimited
  const head = sample[0] ?? "";
  for (const d of [",", "\t", ";", "|"]) {
    const counts = sample.slice(0, 6).map((l) => splitCsvLine(l, d).length);
    const headerCols = splitCsvLine(head, d);
    const looksHeader = headerCols.length >= 2 && headerCols.every((c) => c.trim() && !TS_PREFIXES.some((re) => re.test(c)) && !/^\d+$/.test(c.trim()));
    if (counts[0] >= 2 && counts.every((c) => c === counts[0]) && looksHeader) {
      const headers = headerCols.map((h) => h.trim());
      const first = lines.findIndex((l) => l.trim());
      lines.forEach((l, i) => {
        if (i <= first || !l.trim()) return;
        const cells = splitCsvLine(l, d);
        if (cells.length !== headers.length) return reject(i + 1, `expected ${headers.length} columns, found ${cells.length}`, l);
        const raw: Raw = {};
        headers.forEach((h, k) => (raw[h] = cells[k] === "" ? null : cells[k]));
        records.push({ line: i + 1, raw, rawText: "" });
      });
      return { format: "csv", delimiter: d === "\t" ? "tab" : d, records, rejected, totalLines: lines.length };
    }
  }

  // Line-based text formats (including LogHub BGL, HDFS, OpenStack, Apache, Syslog)
  const bglRe = /^\S+\s+\d{9,12}\s+\d{4}\.\d{2}\.\d{2}\s+\S+\s+\d{4}-\d{2}-\d{2}-\d{2}\.\d{2}\.\d{2}/;
  const hdfsRe = /^\d{6}\s+\d{6}\s+\d+\s+(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\s+[^:\s]+:/i;
  const openstackRe = /^\S+\.log\S*\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+\d+\s+(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|CRITICAL)\s+\S+/i;
  const apacheRe = /^(\S+) \S+ \S+ \[[^\]]+\] "\S+ \S+[^"]*" \d{3} /;
  const syslogRe = /^(?:<\d+>)?[A-Z][a-z]{2}\s+\d{1,2}\s\d{2}:\d{2}:\d{2}\s+\S+\s+[\w\-./]+(?:\[\d+\])?:/;
  const format =
    sample.filter((l) => bglRe.test(l)).length >= sample.length * 0.6
      ? "bgl"
      : sample.filter((l) => hdfsRe.test(l)).length >= sample.length * 0.6
        ? "hdfs"
        : sample.filter((l) => openstackRe.test(l)).length >= sample.length * 0.6
          ? "openstack"
          : sample.filter((l) => apacheRe.test(l)).length >= sample.length * 0.6
            ? "apache"
            : sample.filter((l) => syslogRe.test(l)).length >= sample.length * 0.6
              ? "syslog"
              : "text";
  let prev: { line: number; raw: Raw } | null = null;
  lines.forEach((l, i) => {
    if (!l.trim()) return;
    const raw = parseTextLine(l, format, filename);
    if (raw) {
      prev = { line: i + 1, raw };
      records.push({ line: i + 1, raw, rawText: l });
    } else if (prev && /^\s+|^(at |Caused by|\.\.\.)/.test(l)) {
      prev.raw.message = `${String(prev.raw.message ?? "")}\n${l.trim()}`.slice(0, 4000); // stack-trace continuation
    } else reject(i + 1, "no recognizable timestamp", l);
  });
  return { format, records, rejected, totalLines: lines.length };
}

// ----------------------------------------------------------------- mapping

export function suggestMapping(keys: string[]): Mapping {
  const byNorm = new Map(keys.map((k) => [norm(k), k]));
  const mapping: Mapping = {};
  for (const f of CANONICAL_FIELDS) {
    for (const a of FIELD_ALIASES[f]) {
      const hit = byNorm.get(norm(a));
      if (hit) {
        mapping[f] = hit;
        break;
      }
    }
  }
  const used = new Set(Object.values(mapping));
  for (const mname of METRIC_NAMES) {
    for (const a of METRIC_ALIASES[mname]) {
      const hit = byNorm.get(norm(a));
      if (hit && !used.has(hit)) {
        mapping[mname] = hit;
        used.add(hit);
        break;
      }
    }
  }
  return mapping;
}

const toNum = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/ms$|%$/i, ""));
  return Number.isFinite(n) ? n : null;
};
const toStr = (v: unknown): string | null => (v == null || v === "" ? null : String(v));

export interface IngestOptions {
  datasetId: string;
  filename?: string;
  mapping?: Mapping;
  redaction: RedactionOptions;
  defaultYear?: number;
  synthetic?: boolean;
}

export interface IngestResult {
  events: LogEvent[];
  templates: LogTemplate[];
  report: IngestionReport;
}

export function ingestText(text: string, opts: IngestOptions): IngestResult {
  const parsed = detectAndParse(text, opts.filename);
  return ingestParsed(parsed, opts);
}

export function previewText(text: string, filename?: string, redaction: RedactionOptions = { emails: true, customPatterns: [] }) {
  const parsed = detectAndParse(text, filename);
  const keys = new Set<string>();
  parsed.records.slice(0, 200).forEach((r) => Object.keys(r.raw).forEach((k) => keys.add(k)));
  return {
    format: parsed.format,
    delimiter: parsed.delimiter,
    totalLines: parsed.totalLines,
    fields: [...keys],
    suggestedMapping: suggestMapping([...keys]),
    sample: parsed.records.slice(0, 12).map((r) => redactUnknown(r.raw, redaction)),
    rejectedSample: parsed.rejected.slice(0, 10).map((r) => ({ ...r, raw: redact(r.raw, redaction).text })),
    rejectedCount: parsed.rejected.length,
  };
}

export function ingestParsed(parsed: ParsedInput, opts: IngestOptions): IngestResult {
  const runRedact = compileRedactor(opts.redaction);
  const keys = new Set<string>();
  parsed.records.slice(0, 500).forEach((r) => Object.keys(r.raw).forEach((k) => keys.add(k)));
  const mapping: Mapping = { ...suggestMapping([...keys]), ...(opts.mapping ?? {}) };
  const rejected = parsed.rejected.map((r) => ({ ...r, raw: r.raw ? runRedact(r.raw).text : "" }));
  const rejectedAdd = (line: number, reason: string, raw: string) => {
    const safeRaw = rejected.length < LIMITS.maxRejectedSample ? runRedact(raw.slice(0, 300)).text : "";
    rejected.push({ line, reason, raw: safeRaw });
  };
  const seen = new Set<string>();
  const events: LogEvent[] = [];
  const sev: Record<string, number> = {};
  const services = new Set<string>();
  const metricSeen = new Set<string>();
  let dupes = 0;
  let missingTs = parsed.rejected.filter((r) => r.reason.includes("timestamp")).length;
  let missingSvc = 0;
  let missingSev = 0;
  let redactions = 0;
  let assumedUtc = 0;
  let outOfOrder = 0;
  let lastTs = -Infinity;
  const get = (raw: Raw, f: CanonicalField | MetricName): unknown => (mapping[f] ? raw[mapping[f]!] : undefined);

  for (const rec of parsed.records) {
    try {
      const raw = rec.raw;
      const tsv = parseTimestamp(get(raw, "timestamp"), { defaultYear: opts.defaultYear });
      if (!tsv) {
        missingTs++;
        rejectedAdd(rec.line, get(raw, "timestamp") == null ? "missing timestamp" : `unparseable timestamp "${String(get(raw, "timestamp")).slice(0, 40)}"`, JSON.stringify(raw));
        continue;
      }
      if (tsv.assumedUtc) assumedUtc++;
      const metrics: Partial<Record<MetricName, number>> = {};
      for (const mn of METRIC_NAMES) {
        const n = toNum(get(raw, mn));
        if (n != null) {
          metrics[mn] = n;
          metricSeen.add(mn);
        }
      }
      const attrsRaw: Record<string, AttrValue> = {};
      const mapped = new Set(Object.values(mapping));
      for (const [k, v] of Object.entries(raw)) {
        if (mapped.has(k) || v == null || v === "") continue;
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") attrsRaw[k] = typeof v === "string" ? v.slice(0, 300) : v;
        if (Object.keys(attrsRaw).length >= 24) break;
      }
      let msgRaw = toStr(get(raw, "message")) ?? "";
      const kv = parseKeyValues(msgRaw);
      let statusCode = toNum(get(raw, "status_code"));
      let duration = toNum(get(raw, "duration_ms"));
      if (statusCode == null && typeof kv.status === "number" && kv.status >= 100 && kv.status < 600) statusCode = kv.status;
      if (duration == null) {
        const d = kv.duration_ms ?? kv.duration ?? kv.latency ?? kv.latency_ms ?? kv.elapsed_ms;
        if (typeof d === "number") duration = d;
      }
      for (const [k, v] of Object.entries(kv)) if (!(k in attrsRaw)) attrsRaw[k] = v;
      if (!msgRaw && Object.keys(metrics).length === 0) {
        msgRaw = "(empty message)";
      }
      const mr = runRedact(msgRaw);
      const ar = redactAttrs(attrsRaw, opts.redaction, runRedact);
      redactions += mr.count + ar.count;
      let severity = normalizeSeverity(get(raw, "severity"));
      if (severity === "unknown") {
        missingSev++;
        if (statusCode != null && statusCode >= 500) severity = "error";
        else if (/\b(error|exception|fail(ed|ure)?|fatal|panic)\b/i.test(msgRaw)) severity = "error";
        else if (/\bwarn(ing)?\b/i.test(msgRaw)) severity = "warn";
      }
      const svcRaw = toStr(get(raw, "service_name"));
      if (!svcRaw) missingSvc++;
      const service = (svcRaw ?? "unknown-service").trim().slice(0, 80);
      const trace = toStr(get(raw, "trace_id"));
      const span = toStr(get(raw, "span_id"));
      const host = toStr(get(raw, "host"));
      const key = `${tsv.ms}|${service}|${mr.text}|${host ?? ""}|${trace ?? ""}|${span ?? ""}|${Object.keys(metrics).length ? JSON.stringify(metrics) : ""}`;
      if (seen.has(key)) {
        dupes++;
        continue;
      }
      seen.add(key);
      const explicitType = toStr(get(raw, "event_type"));
      const etype = classifyEvent(mr.text, severity, explicitType, Object.keys(metrics).length > 0, statusCode);
      const tpl = toTemplate(mr.text);
      sev[severity] = (sev[severity] ?? 0) + 1;
      services.add(service);
      if (tsv.ms < lastTs) outOfOrder++;
      lastTs = Math.max(lastTs, tsv.ms);
      const ev: LogEvent = {
        event_id: "",
        timestamp: tsv.ms,
        observed_timestamp: null,
        service_name: service,
        component: toStr(get(raw, "component")),
        environment: toStr(get(raw, "environment")),
        host,
        instance_id: toStr(get(raw, "instance_id")),
        severity,
        message: mr.text.slice(0, 2000),
        message_template: tpl,
        template_id: `tpl-${shortHash(service.length > 0 ? tpl : tpl, 7)}`,
        event_type: etype,
        error_code: toStr(get(raw, "error_code")),
        trace_id: trace,
        span_id: span,
        request_id: toStr(get(raw, "request_id")),
        deployment_version: toStr(get(raw, "deployment_version")),
        region: toStr(get(raw, "region")),
        duration_ms: duration,
        status_code: statusCode,
        attributes: ar.attrs,
        dataset_id: opts.datasetId,
        source_reference: `${opts.filename ?? "dataset"}:${rec.line}`,
        ...metrics,
      };
      events.push(ev);
    } catch (e) {
      rejectedAdd(rec.line, `unexpected parse failure: ${(e as Error).message}`, "");
    }
  }

  const lineByEvent = new WeakMap<LogEvent, number>();
  // Preserve line order on timestamp ties in O(1) without slow localeCompare
  events.forEach((e) => {
    const idx = e.source_reference.lastIndexOf(":");
    lineByEvent.set(e, idx >= 0 ? Number(e.source_reference.slice(idx + 1)) || 0 : 0);
  });
  events.sort((a, b) => a.timestamp - b.timestamp || (lineByEvent.get(a) ?? 0) - (lineByEvent.get(b) ?? 0));
  const pad = String(events.length).length;
  events.forEach((e, i) => (e.event_id = `evt-${String(i + 1).padStart(Math.max(6, pad), "0")}`));

  const tmap = new Map<string, LogTemplate>();
  for (const e of events) {
    if (e.event_type === "metric") continue;
    let t = tmap.get(e.template_id);
    if (!t) {
      t = { id: e.template_id, template: e.message_template, firstSeen: e.timestamp, count: 0, errorCount: 0, warnCount: 0, services: [] };
      tmap.set(e.template_id, t);
    }
    t.count++;
    if (e.severity === "error" || e.severity === "fatal") t.errorCount++;
    if (e.severity === "warn") t.warnCount++;
    if (!t.services.includes(e.service_name)) t.services.push(e.service_name);
  }

  const warnings: string[] = [];
  const total = parsed.records.length + parsed.rejected.length;
  if (rejected.length) warnings.push(`${rejected.length} record(s) rejected (${((rejected.length / Math.max(1, total)) * 100).toFixed(1)}%). Inspect the rejected sample.`);
  if (dupes) warnings.push(`${dupes} duplicate record(s) removed.`);
  if (assumedUtc > 0) warnings.push(`${assumedUtc} timestamp(s) had no timezone and were interpreted as UTC.`);
  if (outOfOrder) warnings.push(`${outOfOrder} out-of-order record(s) were re-sorted chronologically.`);
  if (missingSvc) warnings.push(`${missingSvc} record(s) had no service identifier and were attributed to "unknown-service". Map a service field for service-level analysis.`);
  if (missingSev) warnings.push(`${missingSev} record(s) had no recognizable severity; severity was inferred from message/status where possible.`);
  if (!metricSeen.size) warnings.push("No metric fields detected: metric-based detectors (latency, resource, queue) are unavailable; only log-derived signals will be used.");
  if (events.length && events.length < 200) warnings.push("Very small dataset: baselines and forecasts will likely have insufficient data.");
  if (!opts.synthetic && !events.some((e) => e.trace_id)) warnings.push("No trace identifiers found: trace-based correlation unavailable.");
  const range = events.length ? { start: events[0].timestamp, end: events[events.length - 1].timestamp } : null;
  if (range && range.end - range.start < 30 * 60000) warnings.push("Dataset spans less than 30 minutes: baseline period will be too short for reliable anomaly detection.");

  const report: IngestionReport = {
    format: parsed.format,
    delimiter: parsed.delimiter,
    totalRecords: total,
    parsedRecords: events.length,
    rejectedRecords: rejected.length,
    duplicateRecords: dupes,
    missingTimestamps: missingTs,
    missingServices: missingSvc,
    missingSeverity: missingSev,
    services: [...services].sort(),
    severityDistribution: sev,
    timeRange: range,
    metricFields: [...metricSeen],
    mapping: Object.fromEntries(Object.entries(mapping).map(([k, v]) => [k, v ?? null])),
    warnings,
    rejectedSample: rejected.slice(0, LIMITS.maxRejectedSample),
    redactions,
    synthetic: !!opts.synthetic,
  };
  return { events, templates: [...tmap.values()], report };
}
