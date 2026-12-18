import type { AnalysisConfig, ServiceConfig } from "./types";
import { DEMO_DEPENDENCIES, DEMO_SERVICES } from "./topology";
import { shortHash } from "./util";

export const ALGORITHM_VERSION = "logpulse-engine/1.0.0";

export function defaultConfig(): AnalysisConfig {
  const services: Record<string, ServiceConfig> = {};
  for (const [id, s] of Object.entries(DEMO_SERVICES)) {
    services[id] = { tier: s.tier, sloLatencyMs: s.sloLatencyMs, sloErrorRate: s.sloErrorRate, sloAvailability: s.sloAvailability, label: s.label };
  }
  return {
    version: "cfg-1",
    sensitivity: 5,
    windowMinutes: 5,
    baselineMinutes: 90,
    minSamplesPerWindow: 8,
    minBaselineWindows: 6,
    persistenceWindows: 2,
    correlationGapMinutes: 20,
    forecastHorizonMinutes: 30,
    forecastWindows: 6,
    // Illustrative starting weights (NOT validated enterprise constants). Normalized at use.
    riskWeights: { anomalySeverity: 25, deterioration: 20, persistence: 15, dependencyImpact: 15, pressure: 15, similarity: 10 },
    riskThresholds: { moderate: 25, high: 50, critical: 75 },
    warningRiskThreshold: 50,
    services,
    dependencies: DEMO_DEPENDENCIES.map((d) => ({ ...d })),
    redaction: { emails: true, customPatterns: [] },
    retentionDays: 30,
  };
}

export interface ValidationResult {
  config: AnalysisConfig;
  errors: string[];
}

const num = (v: unknown, lo: number, hi: number, name: string, errors: string[], fallback: number): number => {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) {
    errors.push(`${name} must be a number between ${lo} and ${hi}`);
    return fallback;
  }
  return n;
};

/** Validates a partial config patch on top of a base config. Invalid fields are rejected, never silently clamped. */
export function validateConfig(patch: unknown, base: AnalysisConfig = defaultConfig()): ValidationResult {
  const errors: string[] = [];
  const p = (patch && typeof patch === "object" ? patch : {}) as Record<string, unknown>;
  const c: AnalysisConfig = JSON.parse(JSON.stringify(base));

  c.sensitivity = num(p.sensitivity, 1, 10, "sensitivity", errors, c.sensitivity);
  c.windowMinutes = num(p.windowMinutes, 1, 60, "windowMinutes", errors, c.windowMinutes);
  c.baselineMinutes = num(p.baselineMinutes, 20, 600, "baselineMinutes", errors, c.baselineMinutes);
  c.minSamplesPerWindow = num(p.minSamplesPerWindow, 1, 500, "minSamplesPerWindow", errors, c.minSamplesPerWindow);
  c.minBaselineWindows = num(p.minBaselineWindows, 3, 100, "minBaselineWindows", errors, c.minBaselineWindows);
  c.persistenceWindows = num(p.persistenceWindows, 1, 6, "persistenceWindows", errors, c.persistenceWindows);
  c.correlationGapMinutes = num(p.correlationGapMinutes, 1, 120, "correlationGapMinutes", errors, c.correlationGapMinutes);
  c.forecastHorizonMinutes = num(p.forecastHorizonMinutes, 5, 240, "forecastHorizonMinutes", errors, c.forecastHorizonMinutes);
  c.forecastWindows = num(p.forecastWindows, 4, 30, "forecastWindows", errors, c.forecastWindows);
  c.warningRiskThreshold = num(p.warningRiskThreshold, 10, 95, "warningRiskThreshold", errors, c.warningRiskThreshold);
  c.retentionDays = num(p.retentionDays, 1, 365, "retentionDays", errors, c.retentionDays);

  if (p.riskWeights && typeof p.riskWeights === "object") {
    const w = p.riskWeights as Record<string, unknown>;
    for (const k of Object.keys(c.riskWeights) as (keyof typeof c.riskWeights)[]) {
      if (w[k] !== undefined) c.riskWeights[k] = num(w[k], 0, 100, `riskWeights.${k}`, errors, c.riskWeights[k]);
    }
    if (Object.values(c.riskWeights).reduce((a, b) => a + b, 0) <= 0) {
      errors.push("riskWeights must not all be zero");
      c.riskWeights = base.riskWeights;
    }
  }
  if (p.riskThresholds && typeof p.riskThresholds === "object") {
    const t = p.riskThresholds as Record<string, unknown>;
    const m = num(t.moderate, 1, 98, "riskThresholds.moderate", errors, c.riskThresholds.moderate);
    const h = num(t.high, 2, 99, "riskThresholds.high", errors, c.riskThresholds.high);
    const k = num(t.critical, 3, 100, "riskThresholds.critical", errors, c.riskThresholds.critical);
    if (!(m < h && h < k)) errors.push("riskThresholds must satisfy moderate < high < critical");
    else c.riskThresholds = { moderate: m, high: h, critical: k };
  }
  if (p.services && typeof p.services === "object") {
    for (const [id, raw] of Object.entries(p.services as Record<string, Record<string, unknown>>)) {
      if (!/^[\w.\-:]{1,80}$/.test(id)) {
        errors.push(`invalid service id: ${id}`);
        continue;
      }
      const cur = c.services[id] ?? { tier: 2, sloLatencyMs: 500, sloErrorRate: 0.02, sloAvailability: 99.5 };
      const tier = num(raw.tier, 0, 3, `services.${id}.tier`, errors, cur.tier);
      c.services[id] = {
        ...cur,
        tier: Math.round(tier) as 0 | 1 | 2 | 3,
        sloLatencyMs: num(raw.sloLatencyMs, 1, 600000, `services.${id}.sloLatencyMs`, errors, cur.sloLatencyMs),
        sloErrorRate: num(raw.sloErrorRate, 0.0001, 1, `services.${id}.sloErrorRate`, errors, cur.sloErrorRate),
        sloAvailability: num(raw.sloAvailability, 50, 100, `services.${id}.sloAvailability`, errors, cur.sloAvailability),
      };
    }
  }
  if (Array.isArray(p.dependencies)) {
    const deps: { from: string; to: string }[] = [];
    for (const d of p.dependencies as { from?: unknown; to?: unknown }[]) {
      if (typeof d?.from === "string" && typeof d?.to === "string" && d.from !== d.to && /^[\w.\-:]{1,80}$/.test(d.from) && /^[\w.\-:]{1,80}$/.test(d.to)) deps.push({ from: d.from, to: d.to });
      else errors.push("each dependency needs distinct string `from` and `to` ids");
    }
    c.dependencies = deps.slice(0, 500);
  }
  if (p.redaction && typeof p.redaction === "object") {
    const r = p.redaction as Record<string, unknown>;
    if (typeof r.emails === "boolean") c.redaction.emails = r.emails;
    if (Array.isArray(r.customPatterns)) {
      const pats: string[] = [];
      for (const pat of r.customPatterns.slice(0, 20)) {
        if (typeof pat !== "string" || pat.length > 200) {
          errors.push("custom redaction patterns must be strings of at most 200 characters");
          continue;
        }
        if (/(\+|\*|\{[^}]+\})\s*\)(\+|\*|\{)/.test(pat)) {
          errors.push(`unsafe nested quantifier in redaction regex: ${pat}`);
          continue;
        }
        try {
          new RegExp(pat);
          pats.push(pat);
        } catch {
          errors.push(`invalid redaction regex: ${pat}`);
        }
      }
      c.redaction.customPatterns = pats;
    }
  }
  return { config: c, errors };
}

/** Hash of settings that influence analysis outputs - used as cache key and for run records. */
export function configHash(c: AnalysisConfig): string {
  const { version: _v, retentionDays: _r, ...rest } = c;
  void _v;
  void _r;
  return shortHash(JSON.stringify(rest), 8);
}
