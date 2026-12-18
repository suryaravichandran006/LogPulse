export interface RedactionOptions {
  emails: boolean;
  customPatterns: string[];
}

interface Rule {
  name: string;
  re: RegExp;
  replace: string | ((m: string, ...g: string[]) => string);
}

const RULES: Rule[] = [
  { name: "private-key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replace: "[REDACTED_PRIVATE_KEY]" },
  { name: "authorization", re: /(authorization\s*[:=]\s*)(bearer\s+|basic\s+)?[A-Za-z0-9._~+/=-]{8,}/gi, replace: (_m, p1: string, p2: string) => `${p1}${p2 ?? ""}[REDACTED]` },
  { name: "api-header", re: /((?:x-api-key|x-goog-api-key|cookie|set-cookie)\s*[:=]\s*)([^\r\n;]{6,})/gi, replace: (_m, p1: string) => `${p1}[REDACTED]` },
  { name: "bearer", re: /\bbearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, replace: "Bearer [REDACTED]" },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{3,}\b/g, replace: "[REDACTED_JWT]" },
  { name: "connstr", re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):([^\s@/]+)@/gi, replace: (_m, p1: string) => `${p1}:[REDACTED]@` },
  { name: "secret-kv", re: /\b(password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|session[_-]?(?:id|token)|sessionid|client[_-]?secret|private[_-]?key)(["']?\s*[=:]\s*["']?)([^\s"',;&]{2,})/gi, replace: (_m, p1: string, p2: string) => `${p1}${p2}[REDACTED]` },
  { name: "aws", re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: "[REDACTED_AWS_KEY]" },
  { name: "provider-token", re: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{20,}|rk_live_[A-Za-z0-9]{16,}|pk_live_[A-Za-z0-9]{16,})\b/g, replace: "[REDACTED_TOKEN]" },
  { name: "ssn", re: /\b\d{3}-\d{2}-\d{4}\b/g, replace: "[REDACTED_ID]" },
  { name: "card", re: /\b(?:\d[ -]?){13,16}\b/g, replace: (m: string) => (m.replace(/\D/g, "").length >= 13 && /[ -]/.test(m) ? "[REDACTED_CARD]" : m) },
];

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

export type CompiledRedactor = (text: string) => { text: string; count: number };

export function compileRedactor(opts: RedactionOptions): CompiledRedactor {
  const custom: RegExp[] = [];
  for (const pat of opts.customPatterns) {
    try {
      custom.push(new RegExp(pat, "g"));
    } catch {
      /* invalid patterns are rejected at config validation; ignore here */
    }
  }
  return (text: string) => {
    let count = 0;
    let out = text;
    const apply = (re: RegExp, rep: Rule["replace"]) => {
      re.lastIndex = 0;
      out = out.replace(re, (...args: unknown[]) => {
        const m = args[0] as string;
        const r = typeof rep === "string" ? rep : (rep as (m: string, ...g: string[]) => string)(m, ...(args.slice(1) as string[]));
        if (r !== m) count++;
        return r;
      });
    };
    for (const r of RULES) apply(r.re, r.replace);
    if (opts.emails) apply(EMAIL, "[REDACTED_EMAIL]");
    for (const re of custom) apply(re, "[REDACTED_CUSTOM]");
    return { text: out, count };
  };
}

export function redact(text: string, opts: RedactionOptions): { text: string; count: number } {
  return compileRedactor(opts)(text);
}

export function redactAttrs<T extends Record<string, string | number | boolean>>(
  attrs: T,
  opts: RedactionOptions,
  compiled?: CompiledRedactor,
): { attrs: T; count: number } {
  const run = compiled ?? compileRedactor(opts);
  let count = 0;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === "string") {
      if (/pass(word)?|secret|token|api[_-]?key|authorization|cookie/i.test(k)) {
        out[k] = "[REDACTED]";
        count++;
      } else {
        const r = run(v);
        out[k] = r.text;
        count += r.count;
      }
    } else out[k] = v;
  }
  return { attrs: out as T, count };
}

export function redactUnknown<T>(val: T, opts: RedactionOptions = { emails: true, customPatterns: [] }, depth = 0): T {
  if (val == null || typeof val === "number" || typeof val === "boolean") return val;
  if (typeof val === "string") return redact(val, opts).text as T;
  if (depth >= 6) return val;
  if (Array.isArray(val)) return val.map((item) => redactUnknown(item, opts, depth + 1)) as T;
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (/pass(word)?|secret|token|api[_-]?key|authorization|cookie|private[_-]?key/i.test(k) && typeof v === "string") {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactUnknown(v, opts, depth + 1);
      }
    }
    return out as T;
  }
  return val;
}
