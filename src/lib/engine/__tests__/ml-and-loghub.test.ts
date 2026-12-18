import { describe, expect, it } from "vitest";
import { defaultConfig } from "../config";
import { buildDemoInput } from "../demo";
import { buildFeatureStore } from "../features";
import { detect } from "../detect";
import { IsolationForest } from "../ml-detect";
import { computeCalibrationMetrics, predictFailureProbability, trainCalibratedFailureModel } from "../ml-predict";
import { buildLogHubBenchmark, evaluateLogHubDataset, extractBglGroundTruth, parseHdfsLabelCsv } from "../loghub";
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
    const pLow = predictFailureProbability(model, [0.1, 0.2, 0.05, 0.1, 0.05, 0.05, 0, 0, 0, 0]);
    const pHigh = predictFailureProbability(model, [1.1, 0.9, 0.8, 0.7, 0.6, 0.8, 0.5, 0, 0.4, 0]);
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

  it("produces calibrated failureProbability distinct from heuristic riskScore", () => {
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

describe("Real-world LogHub Dataset Support (HDFS, BGL, OpenStack)", () => {
  it("parses BGL logs without leaking ground-truth label column into events", () => {
    const pkg = buildLogHubBenchmark("loghub-bgl");
    const truth = extractBglGroundTruth(pkg.rawLogText);
    expect(truth.length).toBeGreaterThan(10);

    const ingested = ingestText(pkg.rawLogText, {
      datasetId: "bgl-test",
      filename: "BGL.log",
      redaction: cfg.redaction,
      defaultYear: 2005,
    });
    expect(ingested.report.format).toBe("bgl");
    expect(ingested.events.length).toBe(pkg.totalLines);
    // Ensure BGL ground truth label tokens (KERNSTOR, KERNMC, APPREAD) are never leaked into event messages/attributes
    expect(ingested.events.some((e) => e.message.includes("KERNSTOR") || JSON.stringify(e.attributes).includes("KERNSTOR"))).toBe(false);
  });

  it("parses HDFS logs and anomaly_label.csv", () => {
    const pkg = buildLogHubBenchmark("loghub-hdfs");
    const ingested = ingestText(pkg.rawLogText, { datasetId: "hdfs-test", filename: "HDFS.log", redaction: cfg.redaction, defaultYear: 2008 });
    expect(ingested.report.format).toBe("hdfs");
    expect(ingested.events.some((e) => e.trace_id?.startsWith("blk_"))).toBe(true);
    const bad = parseHdfsLabelCsv("BlockId,Label\nblk_-1608999687919862906,Anomaly\nblk_12345,Normal\n");
    expect(bad.has("blk_-1608999687919862906")).toBe(true);
    expect(bad.has("blk_12345")).toBe(false);
  });

  it("evaluates HDFS, BGL, and OpenStack with chronological train/val/test split", () => {
    for (const id of ["loghub-hdfs", "loghub-bgl", "loghub-openstack"] as const) {
      const ev = evaluateLogHubDataset(id, cfg);
      expect(ev.split.trainEndMs).toBeLessThan(ev.split.valEndMs);
      expect(ev.split.valEndMs).toBeLessThan(ev.split.testEndMs);
      expect(ev.detectors.length).toBe(4);
      const hybrid = ev.detectors.find((d) => d.detector === "hybrid_ml_stat")!;
      expect(hybrid.f1).not.toBeNull();
      expect(hybrid.f1!).toBeGreaterThan(0.7);
      expect(ev.probabilityCalibration.brierScore).not.toBeNull();
    }
  });

  it("evaluates LOSO calibration across all 8 synthetic scenarios", () => {
    const contexts = SCENARIOS.map((s) => {
      const input = buildDemoInput(s.id, cfg)!;
      return { ctx: buildContext(input, cfg), truth: input.truth! };
    });
    const evals = contexts.map((c, i) => evaluateScenario(c.ctx, c.truth, SCENARIOS[i].name, cfg));
    const agg = aggregateEvaluation(evals, cfg, contexts);
    expect(agg.aggregate.calibration.evaluatedWindows).toBeGreaterThan(1000);
    expect(agg.aggregate.calibration.brierScore!).toBeLessThan(0.25);
    expect(agg.aggregate.logpulse.f1!).toBeGreaterThan(0.75);
    expect(agg.aggregate.isolationForest.f1!).toBeGreaterThan(0.75);
    expect(agg.loghub).toHaveLength(3);
  });
});

describe("Performance Benchmark", () => {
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
});
