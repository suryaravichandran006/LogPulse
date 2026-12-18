/**
 * Genuine Machine Learning Anomaly Detection:
 * 1. Isolation Forest (Liu, Ting, Zhou 2008) over causal standardized multivariate window vectors.
 * 2. Seasonal / diurnal harmonic baseline adjustment when observation span supports it.
 * 3. Causal EWMA concept-drift tracking on benign post-baseline windows.
 *
 * Strictly causal: trees are trained ONLY on the leading baseline period (w < baselineWindows).
 */
import type { AnalysisConfig } from "./types";
import { windowValue, type FeatureStore } from "./features";
import type { Baseline } from "./detect";
import { clamp, mulberry32, quantile, robustZ, round } from "./util";

export const ML_FEATURE_NAMES = [
  "error_z",
  "latency_z",
  "memory_z",
  "cpu_res_z",
  "pool_res_z",
  "disk_z",
  "queue_z",
  "gc_z",
  "traffic_z",
  "novel_err_ratio",
  "timeout_retry_z",
  "local_slope_z",
] as const;

export type MlFeatureName = (typeof ML_FEATURE_NAMES)[number];

interface IsoNode {
  splitAttr: number;
  splitVal: number;
  left: IsoNode | null;
  right: IsoNode | null;
  size: number;
}

function harmonic(n: number): number {
  if (n <= 1) return 0;
  return Math.log(n) + 0.5772156649;
}

/** Average path length of unsuccessful search in a BST of size psi (Liu et al. 2008). */
export function cFactor(psi: number): number {
  if (psi <= 1) return 0;
  if (psi === 2) return 1;
  return 2 * harmonic(psi - 1) - (2 * (psi - 1)) / psi;
}

function buildIsoTree(data: number[][], depth: number, maxDepth: number, rng: () => number): IsoNode {
  const n = data.length;
  if (n <= 1 || depth >= maxDepth) {
    return { splitAttr: -1, splitVal: 0, left: null, right: null, size: n };
  }
  const dims = data[0].length;
  // Pick a dimension with non-zero spread
  const candidates: number[] = [];
  for (let d = 0; d < dims; d++) {
    let mn = Infinity;
    let mx = -Infinity;
    for (let i = 0; i < n; i++) {
      const v = data[i][d];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    if (mx - mn > 1e-9) candidates.push(d);
  }
  if (!candidates.length) {
    return { splitAttr: -1, splitVal: 0, left: null, right: null, size: n };
  }
  const attr = candidates[Math.floor(rng() * candidates.length)];
  let mn = Infinity;
  let mx = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = data[i][attr];
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  const splitVal = mn + rng() * (mx - mn);
  const leftData: number[][] = [];
  const rightData: number[][] = [];
  for (let i = 0; i < n; i++) {
    if (data[i][attr] < splitVal) leftData.push(data[i]);
    else rightData.push(data[i]);
  }
  if (!leftData.length || !rightData.length) {
    return { splitAttr: -1, splitVal: 0, left: null, right: null, size: n };
  }
  return {
    splitAttr: attr,
    splitVal,
    left: buildIsoTree(leftData, depth + 1, maxDepth, rng),
    right: buildIsoTree(rightData, depth + 1, maxDepth, rng),
    size: n,
  };
}

function pathLength(x: number[], node: IsoNode, depth: number): number {
  if (!node.left || !node.right || node.splitAttr < 0) {
    return depth + cFactor(node.size);
  }
  if (x[node.splitAttr] < node.splitVal) return pathLength(x, node.left, depth + 1);
  return pathLength(x, node.right, depth + 1);
}

export class IsolationForest {
  private trees: IsoNode[] = [];
  private psi: number;
  private c: number;

  constructor(private nTrees = 64, private maxSampleSize = 128, private seed = 42) {
    this.psi = 1;
    this.c = 1;
  }

  fit(samples: number[][]): void {
    if (!samples.length) return;
    const rng = mulberry32(this.seed);
    // Add microscopic jitter so zero-variance baseline dimensions still get split boundaries
    // and out-of-distribution spikes on previously quiet signals are isolated cleanly.
    const jittered = samples.map((row) => row.map((v) => v + (rng() - 0.5) * 0.05));
    this.psi = Math.min(this.maxSampleSize, jittered.length);
    this.c = Math.max(1e-6, cFactor(this.psi));
    const maxDepth = Math.ceil(Math.log2(Math.max(2, this.psi)));
    this.trees = [];
    for (let t = 0; t < this.nTrees; t++) {
      // Sample without replacement up to psi
      const indices = Array.from({ length: jittered.length }, (_, i) => i);
      for (let i = 0; i < this.psi; i++) {
        const j = i + Math.floor(rng() * (indices.length - i));
        const tmp = indices[i];
        indices[i] = indices[j];
        indices[j] = tmp;
      }
      const sub = indices.slice(0, this.psi).map((idx) => jittered[idx]);
      this.trees.push(buildIsoTree(sub, 0, maxDepth, rng));
    }
  }

  score(x: number[]): number {
    if (!this.trees.length) return 0.5;
    let total = 0;
    for (const t of this.trees) total += pathLength(x, t, 0);
    const meanPath = total / this.trees.length;
    return clamp(Math.pow(2, -meanPath / this.c), 0, 1);
  }
}

export interface WindowMlScore {
  service: string;
  w: number;
  startMs: number;
  endMs: number;
  ifScore: number;
  threshold: number;
  anomalous: boolean;
  benignLoadShift: boolean;
  missingRatio: number;
  vector: number[];
  topAttributions: { feature: string; contribution: number }[];
  driftDetected: boolean;
  seasonalAdjusted: boolean;
}

export interface MlDetectionModel {
  forestTrained: boolean;
  baselineSamples: number;
  threshold: number;
  /** Per-service-window ML scores indexed by `${service}|${w}` */
  scores: Map<string, WindowMlScore>;
  driftServices: string[];
  seasonalServices: string[];
  buildMs: number;
}

function getZ(
  store: FeatureStore,
  baselines: Map<string, Baseline>,
  config: AnalysisConfig,
  service: string,
  w: number,
  key: string,
  floor: number,
): number | null {
  const feats = store.perService.get(service);
  if (!feats || w < 0 || w >= feats.length) return null;
  const b = baselines.get(`${service}|${key}`);
  if (!b) return null;
  const v = windowValue(feats[w], key, config);
  if (v == null) return null;
  const x = feats[w].metrics.request_rate?.mean ?? null;
  const exp = b.model && x != null ? b.model.a + b.model.b * x + b.resCenter : b.med;
  return robustZ(v, exp, b.mad, floor);
}

/** Causal diurnal/seasonal adjustment: fit 24h sine/cosine only on baseline windows if span >= 12h. */
function fitSeasonalAmplitude(ys: number[], ts: number[]): { a: number; b: number } | null {
  if (ys.length < 24) return null;
  const spanHrs = (ts[ts.length - 1] - ts[0]) / 3600000;
  if (spanHrs < 12) return null;
  // Simple projection onto sin/cos of 24h period after centering
  const meanY = ys.reduce((s, v) => s + v, 0) / ys.length;
  let sSin = 0;
  let sCos = 0;
  let nSin = 0;
  let nCos = 0;
  for (let i = 0; i < ys.length; i++) {
    const angle = (2 * Math.PI * ((ts[i] / 3600000) % 24)) / 24;
    const sv = Math.sin(angle);
    const cv = Math.cos(angle);
    sSin += (ys[i] - meanY) * sv;
    sCos += (ys[i] - meanY) * cv;
    nSin += sv * sv;
    nCos += cv * cv;
  }
  const a = nSin > 1 ? sSin / nSin : 0;
  const b = nCos > 1 ? sCos / nCos : 0;
  return Math.hypot(a, b) > 0.05 * Math.max(1, Math.abs(meanY)) ? { a, b } : null;
}

export function runMlDetection(
  store: FeatureStore,
  baselines: Map<string, Baseline>,
  config: AnalysisConfig,
  baselineWindows: number,
): MlDetectionModel {
  const t0 = performance.now();
  const scores = new Map<string, WindowMlScore>();
  if (baselineWindows < config.minBaselineWindows || !store.services.length) {
    return { forestTrained: false, baselineSamples: 0, threshold: 0.65, scores, driftServices: [], seasonalServices: [], buildMs: performance.now() - t0 };
  }

  // Causal novel-template cumulative tracking per service-window
  const seenInBaseline = new Set<string>();
  for (const [tplId, evs] of store.errTemplateEvents) {
    if (evs.length && evs[0].timestamp < store.baselineEndMs) seenInBaseline.add(tplId);
  }

  // Fit optional seasonal model for request_rate per service using ONLY baseline windows
  const seasonalModels = new Map<string, { a: number; b: number }>();
  const seasonalServices: string[] = [];
  for (const svc of store.services) {
    const feats = store.perService.get(svc)!;
    const ys: number[] = [];
    const ts: number[] = [];
    for (let w = 0; w < baselineWindows && w < feats.length; w++) {
      const rr = feats[w].metrics.request_rate?.mean;
      if (rr != null) {
        ys.push(rr);
        ts.push(feats[w].startMs);
      }
    }
    const sm = fitSeasonalAmplitude(ys, ts);
    if (sm) {
      seasonalModels.set(svc, sm);
      seasonalServices.push(svc);
    }
  }

  const buildVector = (svc: string, w: number): { vec: number[]; missingRatio: number; rawZ: Record<string, number | null>; novelRatio: number } => {
    const feats = store.perService.get(svc)!;
    const f = feats[w];
    const errZ = getZ(store, baselines, config, svc, w, "error_rate", 0.004) ?? getZ(store, baselines, config, svc, w, "error_log_ratio", 0.03);
    const meanLatZ = getZ(store, baselines, config, svc, w, "response_time", 5);
    const p95LatZ = getZ(store, baselines, config, svc, w, "p95_duration", 25);
    const latZ = meanLatZ != null && p95LatZ != null ? Math.max(meanLatZ, p95LatZ) : (meanLatZ ?? p95LatZ);
    const memZ = getZ(store, baselines, config, svc, w, "memory_usage", 1);
    const cpuZ = getZ(store, baselines, config, svc, w, "cpu_usage", 3);
    const poolZ = getZ(store, baselines, config, svc, w, "connection_pool_usage", 2);
    const diskZ = getZ(store, baselines, config, svc, w, "disk_usage", 0.5);
    const queueZ = getZ(store, baselines, config, svc, w, "queue_depth", 15);
    const gcZ = getZ(store, baselines, config, svc, w, "gc_pause_ms", 5);

    let trafZ = getZ(store, baselines, config, svc, w, "request_rate", 1);
    const sm = seasonalModels.get(svc);
    if (trafZ != null && sm && f.metrics.request_rate?.mean != null) {
      const angle = (2 * Math.PI * ((f.startMs / 3600000) % 24)) / 24;
      const adj = sm.a * Math.sin(angle) + sm.b * Math.cos(angle);
      const b = baselines.get(`${svc}|request_rate`);
      if (b) trafZ = robustZ(f.metrics.request_rate.mean - adj, b.med, b.mad, Math.max(0.05 * b.med, 0.5));
    }

    const toZ = getZ(store, baselines, config, svc, w, "timeout_count", 0.8);
    const rtZ = getZ(store, baselines, config, svc, w, "retry_count", 0.8);
    const trZ = toZ != null || rtZ != null ? Math.max(toZ ?? 0, rtZ ?? 0) : null;

    let novelCount = 0;
    let errTotal = 0;
    for (const [tplId, cnt] of Object.entries(f.errTemplates)) {
      errTotal += cnt;
      if (!seenInBaseline.has(tplId)) novelCount += cnt;
    }
    const novelRatio = errTotal > 0 ? novelCount / errTotal : f.count > 0 ? 0 : 0;

    // Causal local slope over [w-2, w-1, w]
    let slopeZ = 0;
    if (w >= 2) {
      const prevLat = getZ(store, baselines, config, svc, w - 2, "response_time", 5);
      const prevMem = getZ(store, baselines, config, svc, w - 2, "memory_usage", 1);
      const dLat = latZ != null && prevLat != null ? (latZ - prevLat) / 2 : 0;
      const dMem = memZ != null && prevMem != null ? (memZ - prevMem) / 2 : 0;
      slopeZ = Math.max(dLat, dMem, 0);
    }

    const zDims = [errZ, latZ, memZ, cpuZ, poolZ, diskZ, queueZ, gcZ, trafZ, trZ];
    const observed = zDims.filter((z) => z != null).length;
    const missingRatio = round(1 - observed / zDims.length, 2);

    // Clip z-values to [-10, 15] for numerical stability; missing telemetry maps to 0 (baseline center, never fabricated high)
    const clipZ = (z: number | null) => (z == null ? 0 : clamp(z, -10, 15));
    const vec = [
      clipZ(errZ),
      clipZ(latZ),
      clipZ(memZ),
      clipZ(cpuZ),
      clipZ(poolZ),
      clipZ(diskZ),
      clipZ(queueZ),
      clipZ(gcZ),
      clipZ(trafZ),
      clamp(novelRatio * 10, 0, 10),
      clipZ(trZ),
      clamp(slopeZ, -5, 10),
    ];
    return {
      vec,
      missingRatio,
      rawZ: { errZ, latZ, memZ, cpuZ, poolZ, diskZ, queueZ, gcZ, trafZ, trZ },
      novelRatio,
    };
  };

  // Collect strictly baseline vectors for Isolation Forest training (NO future data!)
  const baselineVecs: number[][] = [];
  for (const svc of store.services) {
    const feats = store.perService.get(svc)!;
    for (let w = 0; w < baselineWindows && w < feats.length; w++) {
      if (feats[w].total === 0) continue;
      baselineVecs.push(buildVector(svc, w).vec);
    }
  }

  if (baselineVecs.length < 8) {
    return { forestTrained: false, baselineSamples: baselineVecs.length, threshold: 0.65, scores, driftServices: [], seasonalServices, buildMs: performance.now() - t0 };
  }

  // Project onto active dimensions observed during baseline (zero future-window dependence)
  const keyMap: Record<number, string> = { 0: "error_rate", 1: "response_time", 2: "memory_usage", 3: "cpu_usage", 4: "connection_pool_usage", 5: "disk_usage", 6: "queue_depth", 7: "gc_pause_ms", 8: "request_rate", 10: "timeout_count" };
  const activeDims: number[] = [];
  for (let d = 0; d < ML_FEATURE_NAMES.length; d++) {
    if (d === 9 || d === 11) {
      activeDims.push(d);
      continue;
    }
    const k = keyMap[d];
    if (k && store.services.some((svc) => baselines.has(`${svc}|${k}`) || (d === 0 && baselines.has(`${svc}|error_log_ratio`)) || (d === 1 && baselines.has(`${svc}|p95_duration`)))) {
      activeDims.push(d);
    }
  }
  const project = (v: number[]) => (activeDims.length >= 2 ? activeDims.map((d) => v[d]) : v);

  const forest = new IsolationForest(64, 128, 202604);
  forest.fit(baselineVecs.map(project));

  // Calibrate anomaly threshold purely on baseline IF scores + sensitivity modulation
  const baseScores = baselineVecs.map((v) => forest.score(project(v)));
  const q98 = quantile(baseScores, 0.98);
  // Sensitivity 1..10: higher sensitivity lowers margin slightly
  const margin = Math.max(0.03, 0.14 - 0.01 * config.sensitivity);
  const threshold = clamp(Math.max(0.58, q98 + margin), 0.58, 0.74);

  const driftServices: string[] = [];

  for (const svc of store.services) {
    const feats = store.perService.get(svc)!;
    let ewmaErrZ = 0;
    let ewmaLatZ = 0;
    let benignShiftStreak = 0;
    let serviceDrifted = false;

    for (let w = 0; w < feats.length; w++) {
      const f = feats[w];
      if (f.total === 0) continue;
      const { vec, missingRatio, rawZ, novelRatio } = buildVector(svc, w);
      const ifScore = round(forest.score(project(vec)), 4);

      // Compute causal feature attributions by measuring magnitude relative to baseline center (0)
      const contribs = vec
        .map((val, idx) => ({ feature: ML_FEATURE_NAMES[idx], contribution: round(Math.abs(val), 2) }))
        .filter((c) => c.contribution >= 1.5)
        .sort((a, b) => b.contribution - a.contribution)
        .slice(0, 4);

      // Benign load shift guard: traffic surged, while errors, novel templates, resources, and SLOs remain healthy
      const adverseZ = Math.max(
        rawZ.errZ ?? 0,
        (rawZ.latZ ?? 0) >= 4.0 ? rawZ.latZ! : 0,
        rawZ.memZ ?? 0,
        rawZ.poolZ ?? 0,
        rawZ.diskZ ?? 0,
        rawZ.gcZ ?? 0,
        rawZ.trZ ?? 0,
        (rawZ.queueZ ?? 0) >= 6 ? rawZ.queueZ! : 0,
      );
      const benignLoadShift = (rawZ.trafZ ?? 0) >= 1.8 && adverseZ < 2.5 && novelRatio === 0;
      const anomalous = w >= baselineWindows && ifScore >= threshold && !benignLoadShift;

      // Concept drift tracking on post-baseline windows
      if (w >= baselineWindows && !anomalous) {
        ewmaErrZ = 0.9 * ewmaErrZ + 0.1 * (rawZ.errZ ?? 0);
        ewmaLatZ = 0.9 * ewmaLatZ + 0.1 * (rawZ.latZ ?? 0);
        if (Math.abs(rawZ.trafZ ?? 0) >= 2.0 && adverseZ < 2.0) benignShiftStreak++;
        else benignShiftStreak = Math.max(0, benignShiftStreak - 1);
        if (benignShiftStreak >= 4 || Math.abs(ewmaErrZ) > 1.8 || Math.abs(ewmaLatZ) > 1.8) {
          serviceDrifted = true;
        }
      }

      scores.set(`${svc}|${w}`, {
        service: svc,
        w,
        startMs: f.startMs,
        endMs: f.endMs,
        ifScore,
        threshold: round(threshold, 3),
        anomalous,
        benignLoadShift,
        missingRatio,
        vector: vec,
        topAttributions: contribs,
        driftDetected: serviceDrifted,
        seasonalAdjusted: seasonalModels.has(svc),
      });
    }
    if (serviceDrifted) driftServices.push(svc);
  }

  return {
    forestTrained: true,
    baselineSamples: baselineVecs.length,
    threshold: round(threshold, 3),
    scores,
    driftServices,
    seasonalServices,
    buildMs: performance.now() - t0,
  };
}
