/**
 * Trained & Calibrated Failure Prediction Model:
 * - Regularized Logistic Regression trained on causal window features
 * - Platt Scaling calibration strictly on an independent/chronological validation partition
 * - Suppresses calibrated probabilities (returns null) when train or validation data is insufficient
 * - Brier score, ECE (Expected Calibration Error), Log Loss, and tie-safe PR-AUC
 * - Finite-sample conformal residual uncertainty intervals for threshold forecasts
 */
import type { Anomaly, AnalysisConfig, ProbabilityCalibration } from "./types";
import { availableWindows, windowValue, type FeatureStore } from "./features";
import { causalAnomaliesByWindow, metricDefs, SEV_RANK, type Detection, type MetricDef } from "./detect";
import { buildAdjacency, serviceConfig } from "./topology";
import { clamp, quantile, round, theilSen } from "./util";

export const PRED_FEATURE_NAMES = [
  "max_adverse_z",
  "isolation_forest_score",
  "error_slo_ratio",
  "latency_slo_ratio",
  "threshold_progress",
  "projected_progress",
  "persistence_norm",
  "novel_templates_norm",
  "dependency_stress",
  "missing_telemetry_ratio",
] as const;

export interface LabeledWindowSample {
  features: number[];
  label: 0 | 1;
  ts: number;
  source: string;
}

export interface TrainedFailureModel {
  version: string;
  trainedOn: string;
  calibrated: boolean;
  suppressionReason?: string;
  weights: number[];
  bias: number;
  means: number[];
  stds: number[];
  plattA: number;
  plattB: number;
  brierScore: number | null;
  ece: number | null;
  logLoss: number | null;
  prAuc: number | null;
  sampleCount: number;
  trainCount: number;
  valCount: number;
  positiveRate: number;
}

const sigmoid = (z: number) => {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
};

export interface FeatureExtractCache {
  dependsOn?: Map<string, Set<string>>;
  defsByService?: Map<string, MetricDef[]>;
  slopeByKey?: Map<string, ReturnType<typeof theilSen>>;
}

export function extractCausalPredictionFeatures(
  store: FeatureStore,
  det: Detection,
  anomalies: Anomaly[],
  config: AnalysisConfig,
  service: string,
  w: number,
  horizon: number,
  cache?: FeatureExtractCache,
): { features: number[]; missingRatio: number } | null {
  const feats = store.perService.get(service);
  if (!feats || w < 0 || w >= feats.length) return null;
  const availW = w + 1;
  const availEnd = feats[w].endMs;
  if (availEnd <= store.baselineEndMs) return null;

  const slo = serviceConfig(config, service);
  const ml = det.ml.scores.get(`${service}|${w}`);
  const missingRatio = ml?.missingRatio ?? 0.5;
  const ifScore = ml ? clamp((ml.ifScore - 0.45) / 0.4, 0, 1.5) : 0;

  // Causal active anomalies at window w (strictly from anomalies computed as of <= availEnd)
  const activeAtW = anomalies.filter(
    (a) => a.service === service && a.severity !== "info" && a.confirmedAtMs <= availEnd && a.endMs >= feats[w].startMs,
  );
  const maxZ = activeAtW.length ? clamp(Math.max(...activeAtW.map((a) => Math.abs(a.deviation))) / 10, 0, 1.5) : 0;
  const persistence = activeAtW.length ? clamp((availEnd - Math.min(...activeAtW.map((a) => a.startMs))) / (30 * 60000), 0, 1) : 0;
  const novelCount = activeAtW.filter((a) => a.category === "novel_error_pattern").reduce((s, a) => s + a.observed, 0);

  const errV = windowValue(feats[w], "error_rate", config) ?? windowValue(feats[w], "error_log_ratio", config);
  const rtV = windowValue(feats[w], "response_time", config);
  const errRatio = errV != null ? clamp(errV / (3 * slo.sloErrorRate), 0, 1.5) : 0;
  const rtBase = det.baselines.get(`${service}|response_time`)?.med ?? 0;
  const latRatio = rtV != null ? clamp(Math.max(0, rtV - rtBase) / Math.max(1, 2 * slo.sloLatencyMs), 0, 1.5) : 0;

  // Threshold progress & causal Theil-Sen projected progress
  let maxProgress = 0;
  let maxProj = 0;
  let defs = cache?.defsByService?.get(service);
  if (!defs) {
    defs = metricDefs(config, service);
    cache?.defsByService?.set(service, defs);
  }
  for (const key of ["memory_usage", "gc_pause_ms", "disk_usage", "connection_pool_usage", "queue_depth", "response_time", "error_rate", "cpu_usage"]) {
    const b = det.baselines.get(`${service}|${key}`);
    const def = defs.find((d) => d.key === key);
    if (!b || !def?.crit) continue;
    const series: { t: number; v: number }[] = [];
    for (let k = availW - 1; k >= 0 && series.length < config.forecastWindows; k--) {
      const v = windowValue(feats[k], key, config);
      if (v != null) series.unshift({ t: feats[k].startMs + store.windowMs / 2, v });
      else if (series.length) break;
    }
    if (!series.length) continue;
    const cur = series[series.length - 1].v;
    const denom = def.crit - b.med || 1;
    const prog = clamp((cur - b.med) / denom, 0, 1.5);
    if (prog > maxProgress) maxProgress = prog;
    if (series.length >= config.forecastWindows && prog >= 0.1) {
      const sk = `${service}|${key}|${availW}`;
      let fit = cache?.slopeByKey?.get(sk);
      if (fit === undefined) {
        fit = theilSen(series.map((p) => p.t / 60000), series.map((p) => p.v));
        cache?.slopeByKey?.set(sk, fit);
      }
      if (fit && fit.consistency >= 0.7 && fit.slope > 0) {
        const proj = clamp((cur + fit.slope * horizon - b.med) / denom, 0, 1.5);
        if (proj > maxProj) maxProj = proj;
      }
    }
  }

  const dependsOn = cache?.dependsOn ?? buildAdjacency(config.dependencies).dependsOn;
  const deps = [...(dependsOn.get(service) ?? [])];
  const depStress = deps.length
    ? Math.max(
        0,
        ...deps.map((d) =>
          Math.max(
            0,
            ...anomalies
              .filter((a) => a.service === d && a.severity !== "info" && a.confirmedAtMs <= availEnd && a.endMs >= feats[w].startMs)
              .map((a) => SEV_RANK[a.severity] / 4),
          ),
        ),
      )
    : 0;

  return {
    features: [
      maxZ,
      ifScore,
      errRatio,
      latRatio,
      maxProgress,
      maxProj,
      persistence,
      clamp(novelCount / 5, 0, 1),
      clamp(depStress, 0, 1),
      missingRatio,
    ],
    missingRatio,
  };
}

export function computeCalibrationMetrics(preds: { prob: number; label: 0 | 1 }[]) {
  if (!preds.length) return { brierScore: null, ece: null, logLoss: null, prAuc: null };
  let brier = 0;
  let ll = 0;
  const bins: { n: number; sumP: number; sumY: number }[] = Array.from({ length: 10 }, () => ({ n: 0, sumP: 0, sumY: 0 }));
  for (const { prob, label } of preds) {
    const p = clamp(prob, 1e-6, 1 - 1e-6);
    brier += (p - label) ** 2;
    ll += -(label * Math.log(p) + (1 - label) * Math.log(1 - p));
    const b = Math.min(9, Math.floor(p * 10));
    bins[b].n++;
    bins[b].sumP += p;
    bins[b].sumY += label;
  }
  let ece = 0;
  for (const bin of bins) {
    if (bin.n > 0) ece += (bin.n / preds.length) * Math.abs(bin.sumY / bin.n - bin.sumP / bin.n);
  }

  // Tie-safe Precision-Recall AUC (groups identical predicted probabilities before trapezoidal integration)
  const sorted = [...preds].sort((a, b) => b.prob - a.prob);
  const totalPos = preds.filter((p) => p.label === 1).length;
  let prAuc: number | null = null;
  if (totalPos > 0) {
    let tp = 0;
    let fp = 0;
    let prevRec = 0;
    let prevPrec = 1;
    let area = 0;
    let i = 0;
    while (i < sorted.length) {
      const pVal = sorted[i].prob;
      while (i < sorted.length && sorted[i].prob === pVal) {
        if (sorted[i].label === 1) tp++;
        else fp++;
        i++;
      }
      const rec = tp / totalPos;
      const prec = tp / (tp + fp);
      area += (rec - prevRec) * ((prec + prevPrec) / 2);
      prevRec = rec;
      prevPrec = prec;
    }
    prAuc = round(area, 4);
  }
  return {
    brierScore: round(brier / preds.length, 4),
    ece: round(ece, 4),
    logLoss: round(ll / preds.length, 4),
    prAuc,
  };
}

function uncalibratedModel(
  trainedOn: string,
  trainCount: number,
  valCount: number,
  positiveRate: number,
  reason: string,
): TrainedFailureModel {
  const dim = PRED_FEATURE_NAMES.length;
  return {
    version: "logreg-platt-v2",
    trainedOn,
    calibrated: false,
    suppressionReason: reason,
    weights: Array(dim).fill(0),
    bias: 0,
    means: Array(dim).fill(0),
    stds: Array(dim).fill(1),
    plattA: 1,
    plattB: 0,
    brierScore: null,
    ece: null,
    logLoss: null,
    prAuc: null,
    sampleCount: trainCount + valCount,
    trainCount,
    valCount,
    positiveRate,
  };
}

/**
 * Trains L2-regularized Logistic Regression strictly on `trainSamples` and fits
 * Platt calibration strictly on independent `valSamples`.
 * Never falls back to calibrating on training samples; suppresses probabilities if data is insufficient.
 */
export function trainCalibratedFailureModelSplit(
  trainSamples: LabeledWindowSample[],
  valSamples: LabeledWindowSample[],
  trainedOn: string,
): TrainedFailureModel {
  const dim = PRED_FEATURE_NAMES.length;
  const totalCount = trainSamples.length + valSamples.length;
  const totalPos = trainSamples.filter((s) => s.label === 1).length + valSamples.filter((s) => s.label === 1).length;
  const posRate = totalCount ? round(totalPos / totalCount, 4) : 0;

  const trainPos = trainSamples.filter((s) => s.label === 1).length;
  const trainNeg = trainSamples.length - trainPos;
  if (trainSamples.length < 20 || trainPos < 3 || trainNeg < 3) {
    return uncalibratedModel(
      trainedOn,
      trainSamples.length,
      valSamples.length,
      posRate,
      `Insufficient training samples (n=${trainSamples.length}, pos=${trainPos}, neg=${trainNeg}); calibrated probability suppressed.`,
    );
  }

  const valPos = valSamples.filter((s) => s.label === 1).length;
  const valNeg = valSamples.length - valPos;
  if (valSamples.length < 12 || valPos < 2 || valNeg < 2) {
    return uncalibratedModel(
      trainedOn,
      trainSamples.length,
      valSamples.length,
      posRate,
      `Insufficient independent validation samples for calibration (n=${valSamples.length}, pos=${valPos}, neg=${valNeg}); calibrated probability suppressed.`,
    );
  }

  // Fit feature standardization strictly on trainSamples
  const means = Array(dim).fill(0);
  const stds = Array(dim).fill(1);
  for (const s of trainSamples) {
    for (let j = 0; j < dim; j++) means[j] += s.features[j];
  }
  for (let j = 0; j < dim; j++) means[j] /= trainSamples.length;
  const vars = Array(dim).fill(0);
  for (const s of trainSamples) {
    for (let j = 0; j < dim; j++) vars[j] += (s.features[j] - means[j]) ** 2;
  }
  for (let j = 0; j < dim; j++) {
    stds[j] = Math.max(0.05, Math.sqrt(vars[j] / trainSamples.length));
  }
  const standardize = (f: number[]) => f.map((v, j) => clamp((v - means[j]) / stds[j], -6, 6));

  const trainStd = trainSamples.map((s) => ({ x: standardize(s.features), y: s.label }));
  const weights = Array(dim).fill(0);
  let bias = 0;
  const lr = 0.08;
  const l2 = 0.03;
  const epochs = 200;

  for (let ep = 0; ep < epochs; ep++) {
    const gradW = Array(dim).fill(0);
    let gradB = 0;
    for (const s of trainStd) {
      let z = bias;
      for (let j = 0; j < dim; j++) z += weights[j] * s.x[j];
      const p = sigmoid(z);
      const err = p - s.y;
      gradB += err;
      for (let j = 0; j < dim; j++) gradW[j] += err * s.x[j];
    }
    const n = trainStd.length;
    bias -= lr * (gradB / n);
    for (let j = 0; j < dim; j++) {
      weights[j] -= lr * (gradW[j] / n + l2 * weights[j]);
    }
  }

  // Platt scaling strictly on independent validation set (NEVER falls back to trainSamples)
  const logits = valSamples.map((s) => {
    const sx = standardize(s.features);
    let z = bias;
    for (let j = 0; j < dim; j++) z += weights[j] * sx[j];
    return { z, label: s.label };
  });

  let plattA = 1.0;
  let plattB = 0.0;
  for (let ep = 0; ep < 140; ep++) {
    let gA = 0;
    let gB = 0;
    for (const item of logits) {
      const p = sigmoid(plattA * item.z + plattB);
      const err = p - item.label;
      gA += err * item.z;
      gB += err;
    }
    plattA -= 0.05 * (gA / logits.length + 0.02 * (plattA - 1));
    plattB -= 0.05 * (gB / logits.length);
  }
  plattA = clamp(plattA, 0.2, 4.0);

  const calPreds = logits.map((item) => ({
    prob: sigmoid(plattA * item.z + plattB),
    label: item.label,
  }));
  const metrics = computeCalibrationMetrics(calPreds);

  return {
    version: "logreg-platt-v2",
    trainedOn,
    calibrated: true,
    weights: weights.map((w) => round(w, 4)),
    bias: round(bias, 4),
    means: means.map((m) => round(m, 4)),
    stds: stds.map((s) => round(s, 4)),
    plattA: round(plattA, 4),
    plattB: round(plattB, 4),
    ...metrics,
    sampleCount: totalCount,
    trainCount: trainSamples.length,
    valCount: valSamples.length,
    positiveRate: posRate,
  };
}

/**
 * Convenience chronological 70% train / 30% validation split over time-ordered samples.
 * Never leaks calibration onto training samples.
 */
export function trainCalibratedFailureModel(samples: LabeledWindowSample[], trainedOn: string): TrainedFailureModel {
  const ordered = [...samples].sort((a, b) => a.ts - b.ts);
  const splitIdx = Math.floor(ordered.length * 0.7);
  // Ensure strict temporal boundary if timestamps tie at splitIdx
  let cut = splitIdx;
  if (cut > 0 && cut < ordered.length) {
    const boundaryTs = ordered[cut - 1].ts;
    while (cut < ordered.length && ordered[cut].ts === boundaryTs) cut++;
  }
  return trainCalibratedFailureModelSplit(ordered.slice(0, cut), ordered.slice(cut), trainedOn);
}

export function predictFailureProbability(model: TrainedFailureModel, features: number[]): number | null {
  if (!model.calibrated) return null;
  let z = model.bias;
  for (let j = 0; j < Math.min(model.weights.length, features.length); j++) {
    const x = clamp((features[j] - (model.means[j] ?? 0)) / (model.stds[j] || 1), -6, 6);
    z += model.weights[j] * x;
  }
  return round(clamp(sigmoid(model.plattA * z + model.plattB), 0.001, 0.995), 4);
}

export function calibrationInfo(model: TrainedFailureModel): ProbabilityCalibration {
  return {
    modelVersion: model.version,
    trainedOn: model.trainedOn,
    calibrated: model.calibrated,
    brierScore: model.brierScore,
    ece: model.ece,
    ...(model.suppressionReason ? { suppressionReason: model.suppressionReason } : {}),
  };
}

/**
 * Finite-sample conformal-style residual quantile around a Theil-Sen trend line.
 * Scales the 90th-percentile absolute residual by (n+1)/n to preserve coverage on short series.
 */
export function trendResidualBand(xs: number[], ys: number[], slope: number, intercept: number): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 4) return 0;
  const res = ys.slice(0, n).map((y, i) => Math.abs(y - (intercept + slope * xs[i])));
  return quantile(res, 0.9) * ((n + 1) / n);
}

export function buildSamplesFromStore(
  store: FeatureStore,
  det: Detection,
  config: AnalysisConfig,
  horizon: number,
  isPositiveAt: (service: string, windowEndMs: number) => boolean,
  source: string,
  opts?: { startW?: number; endW?: number; anomaliesAt?: (w: number, endMs: number) => Anomaly[] },
): LabeledWindowSample[] {
  const baselineWindows = Math.floor((store.baselineEndMs - store.start) / store.windowMs);
  const availW = availableWindows(store, store.end);
  const fromW = Math.max(baselineWindows, opts?.startW ?? baselineWindows);
  const toW = Math.min(availW, opts?.endW ?? availW);
  const out: LabeledWindowSample[] = [];
  const cache: FeatureExtractCache = {
    dependsOn: buildAdjacency(config.dependencies).dependsOn,
    defsByService: new Map(),
    slopeByKey: new Map(),
  };

  const causalByWin = opts?.anomaliesAt ? null : causalAnomaliesByWindow(store, det, config, fromW, toW);

  for (let w = fromW; w < toW; w++) {
    const endMs = store.start + (w + 1) * store.windowMs;
    // Strictly causal anomaly view at window w's endMs — zero future leakage!
    const anomsAtW = opts?.anomaliesAt ? opts.anomaliesAt(w, endMs) : (causalByWin?.get(w) ?? []);
    for (const svc of store.services) {
      const f = store.perService.get(svc)?.[w];
      if (!f || f.total === 0) continue;
      const feat = extractCausalPredictionFeatures(store, det, anomsAtW, config, svc, w, horizon, cache);
      if (!feat) continue;
      out.push({
        features: feat.features,
        label: isPositiveAt(svc, endMs) ? 1 : 0,
        ts: endMs,
        source,
      });
    }
  }
  return out;
}
