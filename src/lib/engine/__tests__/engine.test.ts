import { describe, expect, it } from "vitest";
import { defaultConfig, validateConfig } from "../config";
import { buildDemoInput } from "../demo";
import { analyzeAt, buildContext, coreAt, normalizeAsOf } from "../orchestrator";
import { SCENARIOS, generateScenario } from "../scenarios";
import { evaluateScenario, aggregateEvaluation } from "../evaluate";
import { ingestText, normalizeSeverity, parseTimestamp, previewText } from "../ingest";
import { redact } from "../redact";
import { mad, median, robustZ, theilSen } from "../util";

const cfg = defaultConfig();
const ctxCache = new Map<string, ReturnType<typeof buildContext>>();
const ctxOf = (id: string) => {
  if (!ctxCache.has(id)) ctxCache.set(id, buildContext(buildDemoInput(id, cfg)!, cfg));
  return ctxCache.get(id)!;
};

describe("ingestion & parsing", () => {
  it("normalises timestamps from many formats", () => {
    expect(parseTimestamp("2025-03-10T08:00:00Z")!.ms).toBe(Date.UTC(2025, 2, 10, 8));
    expect(parseTimestamp("2025-03-10 08:00:00,500")!.ms).toBe(Date.UTC(2025, 2, 10, 8, 0, 0, 500));
    expect(parseTimestamp("10/Mar/2025:08:00:00 +0200")!.ms).toBe(Date.UTC(2025, 2, 10, 6));
    expect(parseTimestamp(1741593600)!.ms).toBe(1741593600000);
    expect(parseTimestamp("081109 203615")!.ms).toBe(Date.UTC(2008, 10, 9, 20, 36, 15));
    expect(parseTimestamp("not a date")).toBeNull();
  });
  it("normalises severity", () => {
    expect(normalizeSeverity("WARNING")).toBe("warn");
    expect(normalizeSeverity("SEVERE")).toBe("error");
    expect(normalizeSeverity(17)).toBe("error");
    expect(normalizeSeverity(undefined)).toBe("unknown");
  });
  it("redacts secrets", () => {
    const r = redact("login password=hunter2 Authorization: Bearer abcdefghijklmnop user a@b.com url=postgres://u:pw123@h/db", { emails: true, customPatterns: [] });
    expect(r.text).not.toContain("hunter2");
    expect(r.text).not.toContain("abcdefghijklmnop");
    expect(r.text).not.toContain("a@b.com");
    expect(r.text).not.toContain("pw123");
    expect(r.count).toBeGreaterThanOrEqual(4);
  });
  it("parses jsonl, csv, syslog, rejects malformed rows without silent discard", () => {
    const jsonl = '{"time":"2025-01-01T00:00:00Z","service":"a","level":"ERROR","msg":"boom"}\nnot json\n{"time":"bad","service":"a","msg":"x"}';
    const r = ingestText(jsonl, { datasetId: "t", redaction: { emails: true, customPatterns: [] } });
    expect(r.report.parsedRecords).toBe(1);
    expect(r.report.rejectedRecords).toBe(2);
    const csv = "timestamp,service,level,message,cpu\n2025-01-01T00:00:00Z,a,INFO,hello,12.5\n2025-01-01T00:00:01Z,a,INFO,hello,\n";
    const c = ingestText(csv, { datasetId: "t", redaction: { emails: true, customPatterns: [] } });
    expect(c.report.format).toBe("csv");
    expect(c.events[0].cpu_usage).toBe(12.5);
    expect(c.events[1].cpu_usage).toBeUndefined(); // missing stays missing
    const sys = "Mar 10 08:00:00 host1 sshd[123]: Failed password for root\nMar 10 08:00:01 host1 kernel: oom";
    expect(ingestText(sys, { datasetId: "t", redaction: { emails: true, customPatterns: [] }, defaultYear: 2025 }).events).toHaveLength(2);
    expect(previewText(csv).fields).toContain("service");
  });
  it("rejects oversized and binary input", () => {
    expect(() => ingestText("a\u0000b", { datasetId: "t", redaction: { emails: true, customPatterns: [] } })).toThrow();
    expect(() => ingestText("x".repeat(11 * 1024 * 1024), { datasetId: "t", redaction: { emails: true, customPatterns: [] } })).toThrow(/too large/i);
  });
  it("stores XSS payloads as inert text", () => {
    const r = ingestText('{"time":"2025-01-01T00:00:00Z","service":"a","msg":"<script>alert(1)</script>"}', { datasetId: "t", redaction: { emails: true, customPatterns: [] } });
    expect(r.events[0].message).toContain("<script>");
  });
});

describe("statistics", () => {
  it("robust z handles zero variance", () => {
    expect(Number.isFinite(robustZ(10, 5, 0, 1))).toBe(true);
    expect(median([1, 2, 3])).toBe(2);
    expect(mad([1, 1, 1])).toBe(0);
  });
  it("theil-sen recovers slope", () => {
    const f = theilSen([0, 1, 2, 3, 4, 5], [1, 3, 5, 7, 9, 11])!;
    expect(f.slope).toBeCloseTo(2);
  });
});

describe("config validation", () => {
  it("rejects invalid values and keeps previous", () => {
    const r = validateConfig({ sensitivity: 99, windowMinutes: 5 });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.config.sensitivity).toBe(cfg.sensitivity);
  });
});

describe("scenario generator", () => {
  it("is deterministic and labels ground truth separately", () => {
    const a = generateScenario("db-pool")!;
    const b = generateScenario("db-pool")!;
    expect(a.records.length).toBe(b.records.length);
    expect(JSON.stringify(a.records.slice(0, 50))).toBe(JSON.stringify(b.records.slice(0, 50)));
    expect(a.truth.onsetMs).not.toBeNull();
    expect(JSON.stringify(a.records)).not.toContain("rootCause");
  });
});

describe("predictive integrity", () => {
  it("replay analysis equals full analysis restricted to data available at that time (no future leakage)", () => {
    const ctx = ctxOf("memory-leak");
    const t = normalizeAsOf(ctx.store, ctx.store.start + 200 * 60000);
    const partial = coreAt(ctx, t);
    const full = coreAt(ctx, ctx.store.end);
    const ids = full.anomalies.filter((a) => a.confirmedAtMs <= t).map((a) => `${a.service}|${a.metric}|${a.startMs}`).sort();
    expect(partial.anomalies.map((a) => `${a.service}|${a.metric}|${a.startMs}`).sort()).toEqual(ids);
    for (const a of partial.anomalies) expect(a.confirmedAtMs).toBeLessThanOrEqual(t);
  });
  it("analysis ignores events after asOf (truncated dataset gives same anomalies)", () => {
    const input = buildDemoInput("memory-leak", cfg)!;
    const t = normalizeAsOf(buildContext(input, cfg).store, input.events[0].timestamp + 200 * 60000);
    const trunc = { ...input, events: input.events.filter((e) => e.timestamp < t) };
    const a = analyzeAt(buildContext(trunc, cfg), t);
    const b = analyzeAt(ctxOf("memory-leak"), t);
    expect(a.anomalies.map((x) => x.id).sort()).toEqual(b.anomalies.map((x) => x.id).sort());
  });
  it("does not feed ground truth into analysis inputs", () => {
    const input = buildDemoInput("memory-leak", cfg)!;
    expect(input.events.some((e) => JSON.stringify(e).includes("ground_truth") || JSON.stringify(e).includes("onsetMs") || JSON.stringify(e).includes("rootCause"))).toBe(false);
  });
  it("does not warm up before the baseline is complete", () => {
    const r = analyzeAt(ctxOf("memory-leak"), ctxOf("memory-leak").store.start + 30 * 60000);
    expect(r.baselineReady).toBe(false);
    expect(r.services.every((s) => s.status === "unknown")).toBe(true);
    expect(r.incidents).toHaveLength(0);
  });
});

describe("scenario outcomes (printed for inspection)", () => {
  const evals = SCENARIOS.map((s) => {
    const ctx = ctxOf(s.id);
    return evaluateScenario(ctx, ctx.input.truth!, s.name, cfg);
  });
  it("evaluates all scenarios", () => {
    const agg = aggregateEvaluation(
      evals,
      cfg,
      SCENARIOS.map((s) => ({ ctx: ctxOf(s.id), truth: ctxOf(s.id).input.truth! })),
    );
    console.log(
      evals.map((e) => `${e.scenarioId.padEnd(18)} warnLead=${e.logpulse.leadMin} anomLead=${e.detectionLeadMin} static=${e.staticBaseline.leadMin} top1=${e.rootTop1AtOnset} top=${e.topService}/${e.topType} typeOK=${e.typeMatchesTruth} FP=${e.logpulse.falseAlertSteps}/${e.staticBaseline.falseAlertSteps} inc=${e.incidents} raw=${e.rawAnomalies} benignMax=${e.maxRiskInBenign}`).join("\n"),
      "\nAGG", JSON.stringify({ lp: agg.aggregate.logpulse, ifOnly: agg.aggregate.isolationForest, st: agg.aggregate.staticBaseline, top1: agg.aggregate.rootTop1, cal: agg.aggregate.calibration, loghub: agg.loghub.map((l) => ({ id: l.id, f1: l.detectors[0].f1, ifF1: l.detectors[1].f1, stF1: l.detectors[3].f1, brier: l.probabilityCalibration.brierScore })) }, null, 0),
    );
    expect(evals).toHaveLength(8);
  });
  it("traffic spike is not escalated to an incident warning", () => {
    const e = evals.find((x) => x.scenarioId === "traffic-spike")!;
    expect(e.logpulse.falseAlertSteps).toBe(0);
    const res = analyzeAt(ctxOf("traffic-spike"), null);
    expect(res.benign.length).toBeGreaterThan(0);
  });
  it("insufficient data yields no fabricated forecast", () => {
    const res = analyzeAt(ctxOf("memory-leak"), ctxOf("memory-leak").store.start + 60 * 60000);
    expect(res.predictions.filter((p) => p.status === "forecast")).toHaveLength(0);
  });
});
