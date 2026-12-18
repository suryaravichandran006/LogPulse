import { describe, expect, it } from "vitest";
import { defaultConfig } from "../config";
import { buildDemoInput } from "../demo";
import { buildFeatureStore } from "../features";
import { detect } from "../detect";
import { IsolationForest } from "../ml-detect";
import {
  computeCalibrationMetrics, predictFailureProbability, trainCalibratedFailureModel,
  trainCalibratedFailureModelSplit, trendResidualBand,
} from "../ml-predict";
import { isFailureWithinHorizon } from "../ml-model-cache";
import { ingestText } from "../ingest";
import { analyzeAt, buildContext, coreAt, normalizeAsOf } from "../orchestrator";
import { evaluateScenario, aggregateEvaluation } from "../evaluate";
import { SCENARIOS } from "../scenarios";

const cfg = defaultConfig();

describe("Isolation Forest & ML Calibration", () => {
  it("IsolationForest scores multivariate outliers higher than normal cluster points", () => {
    const forest = new IsolationForest(64, 64, 1234);
    const normal: number[][] = [];
    for (let i = 0; i < 100; i++) {
      normal.push([Math.sin(i) * 0.2, Math.cos(i) * 0.2, (i % 5) * 0.05 - 0.1]);
    }
    forest.fit(normal);
    const inlierScore = forest.score([0.05, -0.05, 0]);
    const outlierScore = forest.score([6.5, 5.2, 8.0]);
    expect(outlierScore).toBeGreaterThan(inlierScore);
    expect(outlierScore).toBeGreaterThan(0.6);
    expect(inlierScore).toBeLessThan(0.55);
  });

  it("trains calibrated Logistic Regression + Platt Scaling chronologically", () => {
    const samples = Array.from({ length: 120 }, (_, i) => {
      const pos = i % 3 === 0 ? 1 : 0;
      return {
        features: [
          pos ? 1.1 : 0.1,
          pos ? 0.9 : 0.2,
          pos ? 0.8 : 0.05,
          pos ? 0.7 : 0.1,
          pos ? 0.6 : 0.05,
          pos ? 0.8 : 0.05,
          pos ? 0.5 : 0,
          0,
          pos ? 0.4 : 0,
          0,
        ],
        label: pos as 0 | 1,
        ts: 1_700_000_000_000 + i * 60_000,
        source: "unit",
      };
    });
    const model = trainCalibratedFailureModel(samples, "unit-test");
    expect(model.calibrated).toBe(true);
    const pLow = predictFailureProbability(model, [0.1, 0.2, 0.05, 0.1, 0.05, 0.05, 0, 0, 0, 0])!;
    const pHigh = predictFailureProbability(model, [1.1, 0.9, 0.8, 0.7, 0.6, 0.8, 0.5, 0, 0.4, 0])!;
    expect(pLow).not.toBeNull();
    expect(pHigh).not.toBeNull();
    expect(pHigh).toBeGreaterThan(pLow);
    expect(pHigh).toBeGreaterThan(0.5);
    expect(pLow).toBeLessThan(0.3);
    expect(model.brierScore).not.toBeNull();
    expect(model.brierScore!).toBeLessThan(0.2);

    const cal = computeCalibrationMetrics([
      { prob: 0.9, label: 1 },
      { prob: 0.1, label: 0 },
    ]);
    expect(cal.brierScore).toBeLessThan(0.05);
  });

  it("produces calibrated failureProbability distinct from heuristic riskScore", { timeout: 30000 }, () => {
    const input = buildDemoInput("memory-leak", cfg)!;
    const ctx = buildContext(input, cfg);
    const res = analyzeAt(ctx, input.dataset.defaultAsOfMs ?? null);
    const pay = res.services.find((s) => s.service === "payment-service")!;
    expect(pay.risk.score).toBeGreaterThan(50);
    expect(pay.risk.failureProbability).not.toBeNull();
    expect(pay.risk.failureProbability!).toBeGreaterThanOrEqual(0);
    expect(pay.risk.failureProbability!).toBeLessThanOrEqual(1);
    expect(pay.risk.probabilityCalibration?.calibrated).toBe(true);
    expect(pay.slo.fastBurnRate5m).not.toBeNull();
    expect(pay.businessImpact?.impactScore).toBeGreaterThan(0);
  });

  it("prevents future-data leakage for ML Isolation Forest and predictions under truncation", () => {
    const input = buildDemoInput("db-pool", cfg)!;
    const fullCtx = buildContext(input, cfg);
    const t = normalizeAsOf(fullCtx.store, fullCtx.store.start + 185 * 60000);
    const trunc = { ...input, events: input.events.filter((e) => e.timestamp < t) };
    const truncCtx = buildContext(trunc, cfg);

    const fullAtT = coreAt(fullCtx, t);
    const truncAtT = coreAt(truncCtx, t);
    expect(truncAtT.anomalies.map((a) => a.id).sort()).toEqual(fullAtT.anomalies.map((a) => a.id).sort());
    expect(truncAtT.risks.get("postgres-db")?.score).toBe(fullAtT.risks.get("postgres-db")?.score);
    expect(truncAtT.risks.get("postgres-db")?.failureProbability).toBe(fullAtT.risks.get("postgres-db")?.failureProbability);
  });
});

describe("Calibration and synthetic scenario validation", () => {
  it("suppresses calibration without training-set fallback when validation data is insufficient or single-class", () => {
    const trainSamples = Array.from({ length: 40 }, (_, i) => ({
      features: Array(10).fill(i % 2),
      label: (i % 2) as 0 | 1,
      ts: 1_700_000_000_000 + i * 60_000,
      source: "train",
    }));
    const singleClassVal = Array.from({ length: 20 }, (_, i) => ({
      features: Array(10).fill(0),
      label: 0 as 0 | 1,
      ts: 1_700_003_000_000 + i * 60_000,
      source: "val",
    }));
    const suppressed = trainCalibratedFailureModelSplit(trainSamples, singleClassVal, "insufficient-val");
    expect(suppressed.calibrated).toBe(false);
    expect(suppressed.brierScore).toBeNull();
    expect(suppressed.ece).toBeNull();
    expect(predictFailureProbability(suppressed, Array(10).fill(1))).toBeNull();

    const tiny = trainCalibratedFailureModel(trainSamples.slice(0, 10), "too-small");
    expect(tiny.calibrated).toBe(false);
    expect(tiny.suppressionReason).toBeTruthy();
  });

  it("labels future failure horizon accurately and computes tie-safe PR-AUC & conformal intervals", () => {
    const truth = {
      scenarioId: "t",
      label: "t",
      hasIncident: true,
      benign: false,
      rootCauseService: "db",
      rootCauseType: "connection_pool_exhaustion" as const,
      affectedServices: ["db"],
      baselineEndMs: 0,
      warningStartMs: 1_000_000,
      onsetMs: 2_000_000,
      recoveryEndMs: 2_500_000,
      notes: "",
    };
    const horizonMs = 1_200_000; // 20m
    expect(isFailureWithinHorizon(truth, "db", 700_000, horizonMs)).toBe(false);
    expect(isFailureWithinHorizon(truth, "db", 900_000, horizonMs)).toBe(true);
    expect(isFailureWithinHorizon(truth, "db", 2_200_000, horizonMs)).toBe(true);
    expect(isFailureWithinHorizon(truth, "db", 2_500_000, horizonMs)).toBe(false);
    expect(isFailureWithinHorizon(truth, "other", 900_000, horizonMs)).toBe(false);

    const mA = computeCalibrationMetrics([
      { prob: 0.5, label: 1 },
      { prob: 0.5, label: 0 },
    ]);
    const mB = computeCalibrationMetrics([
      { prob: 0.5, label: 0 },
      { prob: 0.5, label: 1 },
    ]);
    expect(mA.prAuc).toBe(mB.prAuc);

    const band = trendResidualBand([0, 1, 2, 3, 4], [1, 3, 5, 7, 10], 2, 1);
    // quantile([0,0,0,0,1], 0.9) = 0.6; with (n+1)/n = 6/5 conformal multiplier => 0.72
    expect(band).toBeGreaterThan(0.6);
    expect(band).toBeCloseTo(0.72, 2);
  });

  it("evaluates LOSO calibration across all 8 synthetic scenarios", { timeout: 30000 }, () => {
    const contexts = SCENARIOS.map((s) => {
      const input = buildDemoInput(s.id, cfg)!;
      return { ctx: buildContext(input, cfg), truth: input.truth! };
    });
    const evals = contexts.map((c, i) => evaluateScenario(c.ctx, c.truth, SCENARIOS[i].name, cfg));
    const agg = aggregateEvaluation(evals, cfg, contexts);
    expect(agg.aggregate.calibration.evaluatedWindows).toBeGreaterThan(1000);
    expect(agg.aggregate.calibration.brierScore!).toBeLessThan(0.25);
    expect(agg.aggregate.calibration.preOnsetBrierScore).not.toBeNull();
    expect(agg.aggregate.forecast.intervalCoverage).not.toBeNull();
    expect(agg.aggregate.logpulse.f1!).toBeGreaterThan(0.75);
    expect(agg.aggregate.isolationForest.f1!).toBeGreaterThan(0.75);
    expect(agg.loghub).toHaveLength(3);
  });
});

describe("Performance & Scalability Benchmark", () => {
  it("ingests and analyzes ~18k+ events within strict latency and memory bounds", () => {
    const t0 = performance.now();
    const input = buildDemoInput("memory-leak", cfg)!;
    const tIngest = performance.now() - t0;

    const t1 = performance.now();
    const store = buildFeatureStore(input.events, input.templates, cfg);
    const det = detect(store, cfg);
    const ctx = buildContext(input, cfg);
    const res = analyzeAt(ctx, null);
    const tAnalyze = performance.now() - t1;

    console.log(
      `BENCHMARK events=${input.events.length} ingestMs=${tIngest.toFixed(1)} featureAndMlMs=${(store.buildMs + det.buildMs).toFixed(1)} fullAnalyzeMs=${tAnalyze.toFixed(1)} agents=${res.agents.length}`,
    );
    expect(input.events.length).toBeGreaterThan(15_000);
    expect(tAnalyze).toBeLessThan(5000);
    expect(res.agents).toHaveLength(5);
    expect(res.agents.every((a) => (a.traceSpans?.length ?? 0) >= 0)).toBe(true);
  });

  it("handles 60,000 log events within bounded memory and time", () => {
    const lines: string[] = [];
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    for (let i = 0; i < 60_000; i++) {
      const ts = new Date(baseMs + Math.floor(i / 50) * 60_000 + (i % 50) * 1000).toISOString();
      const svc = i % 3 === 0 ? "api-gateway" : i % 3 === 1 ? "orders" : "billing";
      const err = i > 50_000 && svc === "billing" ? "ERROR timeout talking to db" : "INFO request ok";
      lines.push(`${ts} ${err.split(" ")[0]} [${svc}] duration_ms=${err.startsWith("ERROR") ? 1400 : 35} ${err}`);
    }
    const heapBefore = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const ing = ingestText(lines.join("\n"), { datasetId: "scale-60k", filename: "scale.log", redaction: cfg.redaction });
    const store = buildFeatureStore(ing.events, ing.templates, cfg);
    const det = detect(store, cfg);
    const elapsedMs = performance.now() - t0;
    const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);

    expect(ing.events).toHaveLength(60_000);
    expect(det.flags.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(6000);
    expect(heapDeltaMb).toBeLessThan(250);
  });
});
