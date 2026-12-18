/**
 * Structured JSON logger with automatic secret redaction.
 * Ensures operational logs never expose raw credentials, tokens, or PII.
 */
import { redact } from "@/lib/engine/redact";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function minLevel(): number {
  const env = (process.env.LOGPULSE_LOG_LEVEL ?? (process.env.NODE_ENV === "test" ? "warn" : "info")).toLowerCase() as LogLevel;
  return LEVEL_ORDER[env] ?? 20;
}

const SENSITIVE_KEY = /pass(word)?|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|session/i;

function sanitizeValue(val: unknown, depth = 0): unknown {
  if (val == null || typeof val === "number" || typeof val === "boolean") return val;
  if (typeof val === "string") {
    return redact(val.slice(0, 1000), { emails: false, customPatterns: [] }).text;
  }
  if (val instanceof Error) {
    return {
      name: val.name,
      message: redact(val.message, { emails: false, customPatterns: [] }).text,
    };
  }
  if (depth >= 3) return "[Truncated]";
  if (Array.isArray(val)) return val.slice(0, 20).map((v) => sanitizeValue(v, depth + 1));
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>).slice(0, 30)) {
      if (SENSITIVE_KEY.test(k)) out[k] = "[REDACTED]";
      else out[k] = sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return String(val);
}

export function sanitizeForAudit(details: Record<string, unknown>): Record<string, unknown> {
  const res = sanitizeValue(details, 0);
  return (res && typeof res === "object" && !Array.isArray(res) ? res : {}) as Record<string, unknown>;
}

export function logEvent(level: LogLevel, msg: string, fields: Record<string, unknown> = {}): void {
  if (LEVEL_ORDER[level] < minLevel()) return;
  const entry = {
    ts: new Date().toISOString(),
    level,
    service: "logpulse-ai",
    msg: redact(msg, { emails: false, customPatterns: [] }).text,
    ...(sanitizeValue(fields, 0) as Record<string, unknown>),
  };
  const line = JSON.stringify(entry);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
}

export const logger = {
  debug: (msg: string, fields?: Record<string, unknown>) => logEvent("debug", msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => logEvent("info", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => logEvent("warn", msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => logEvent("error", msg, fields),
};
