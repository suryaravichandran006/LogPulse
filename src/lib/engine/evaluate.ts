/**
 * Evaluation module. Replays each scenario chronologically; at every step the analytics only see
 * data from windows completed at that time. Ground truth is used here ONLY for scoring.
 * Compares LogPulse hybrid detection with Isolation Forest and a naive static-threshold baseline.
 */
import type { AnalysisConfig, GroundTruth } from "./types";
import { coreAt, type PipelineContext } from "./orchestrator";
import { windowValue } from "./features";
import { isFailureWithinHorizon } from "./ml-model-cache";
import {
  buildSamplesFromStore, computeCalibrationMetrics, extractCausalPredictionFeatures,
  predictFailureProbability, trainCalibratedFailureModelSplit, type FeatureExtractCache, type LabeledWindowSample,
} from "./ml-predict";
import { evaluateLogHubDataset, LOGHUB_DATASETS, type LogHubDatasetEval } from "./loghub";
import { buildAdjacency } from "./topology";
import { median, round } from "./util";

interface Confusion { tp: number; fp: number; fn: number; tn: number }

export interface DetectorScore {
  confusion: Confusion;
  firstAlertMs: number | null;
  leadMin: number | null; // onset - first alert at/after warning start
  falseAlertSteps: number;
}

export interface ScenarioEval {
  scenarioId: string;
  name: string;
  hasIncident: boolean;
  benign: boolean;
  rootCause: string | null;
  rootCauseType: string | null;
  warningStartMs: number | null;
  onsetMs: number | null;
  recoveryEndMs: number | null;
  firstAnomalyMs: number | null;
  detectionLeadMin: number | null;
  logpulse: DetectorScore;
  isolationForest: DetectorScore;
  staticBaseline: DetectorScore;
  warnedBeforeOnset: boolean | null;
  firstForecastMs: number | null;
  forecastLeadMin: number | null;
  topService: string | null;
  topType: string | null;
  rootTop1AtOnset: boolean | null;
  rootTop3AtOnset: boolean | null;
  rootTop1AtWarning: boolean | null;
  typeMatchesTruth: boolean | null;
  rawAnomalies: number;
  incidents: number;
  maxRiskInBenign: number | null;
  forecasts: { issued: number; crossed: number; hits: number; intervalCovered: number; maeMin: number | null };
  steps: number;
}

export interface EvaluationResult {
  runAt: string;
  configHash: string;
  configVersion: string;
  scenarios: ScenarioEval[];
  aggregate: {
    scenarios: number;
    incidentScenarios: number;
    benignScenarios: number;
    logpulse: AggregateScore;
    isolationForest: AggregateScore;
    staticBaseline: AggregateScore;
    rootTop1: number | null;
    rootTop3: number | null;
    typeAccuracy: number | null;
    alertReduction: number | null;
    forecast: { issued: number; crossed: number; hits: number; hitRate: number | null; intervalCoverage: number | null; maeMin: number | null };
    calibration: {
      brierScore: number | null;
      ece: number | null;
      logLoss: number | null;
      prAuc: number | null;
      evaluatedWindows: number;
      preOnsetBrierScore: number | null;
      preOnsetEce: number | null;
      preOnsetPrAuc: number | null;
      preOnsetWindows: number;
      protocol: string;
    };
  };
  loghub: LogHubDatasetEval[];
  notes: string[];
}

export interface AggregateScore {
  precision: number | null;
  recall: number | null;
  f1: number | null;
  fpr: number | null;
  fnr: number | null;
  confusion: Confusion;
  incidentDetectionRate: number | null;
  warnedBeforeOnsetRate: number | null;
  meanLeadMin: number | null;
  medianLeadMin: number | null;
  falseAlertsOnBenign: number;
}

const div = (a: number, b: number) => (b === 0 ? null : a / b);

function score(c: Confusion) {
  const precision = div(c.tp, c.tp + c.fp);
  const recall = div(c.tp, c.tp + c.fn);
  const f1 = precision != null && recall != null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
  return { precision, recall, f1, fpr: div(c.fp, c.fp + c.tn), fnr: div(c.fn, c.fn + c.tp) };
}

function staticBreach(ctx: PipelineContext, w: number): boolean {
  for (const svc of ctx.store.services) {
    const f = ctx.store.perService.get(svc)![w];
    const g = (k: string) => windowValue(f, k, ctx.config);
    const checks: [string, number][] = [["error_rate", 0.05], ["cpu_usage", 90], ["memory_usage", 90], ["disk_usage", 90], ["connection_pool_usage", 95], ["queue_depth", 3000], ["response_time", 1000]];
    for (const [k, thr] of checks) {
      const v = g(k);
      if (v != null && v >= thr) return true;
    }
  }
  return false;
}

export function evaluateScenario(ctx: PipelineContext, truth: GroundTruth, name: string, config: AnalysisConfig): ScenarioEval {
  const { store } = ctx;
  const baselineWindows = Math.floor((store.baselineEndMs - store.start) / store.windowMs);
  const lp: Confusion = { tp: 0, fp: 0, fn: 0, tn: 0 };
  const ifc: Confusion = { tp: 0, fp: 0, fn: 0, tn: 0 };
  const st: Confusion = { tp: 0, fp: 0, fn: 0, tn: 0 };
  let firstWarn: number | null = null;
  let firstIf: number | null = null;
  let firstStatic: number | null = null;
  let firstForecast: number | null = null;
  let firstAnomaly: number | null = null;
  let top1W: boolean | null = null;
  let maxBenign = 0;
  const fcAll: { issuedAt: number; from: number; to: number; thr: number; svc: string; metric: string }[] = [];
  let top1O: boolean | null = null;
  let top3O: boolean | null = null;
  let topSvc: string | null = null;
  let topType: string | null = null;
  let steps = 0;
  let lpFalse = 0;
  let ifFalse = 0;
  let stFalse = 0;

  for (let k = baselineWindows + 1; k <= store.nWindows; k++) {
    const t = k >= store.nWindows ? store.end : store.start + k * store.windowMs;
    const windowStart = store.start + (k - 1) * store.windowMs;
    const core = coreAt(ctx, t);
    steps++;
    const positive = truth.hasIncident && truth.warningStartMs != null && truth.recoveryEndMs != null && windowStart + store.windowMs > truth.warningStartMs && windowStart < truth.recoveryEndMs;
    const alerting = core.incidents.filter((i) => i.riskScore >= config.warningRiskThreshold);
    const lpAlert = alerting.length > 0;
    const ifAlert = store.services.some((svc) => ctx.det.ml.scores.get(`${svc}|${k - 1}`)?.anomalous === true);
    const stAlert = staticBreach(ctx, k - 1);
    if (positive) {
      lpAlert ? lp.tp++ : lp.fn++;
      ifAlert ? ifc.tp++ : ifc.fn++;
      stAlert ? st.tp++ : st.fn++;
    } else {
      lpAlert ? (lp.fp++, lpFalse++) : lp.tn++;
      ifAlert ? (ifc.fp++, ifFalse++) : ifc.tn++;
      stAlert ? (st.fp++, stFalse++) : st.tn++;
    }
    if (truth.benign) maxBenign = Math.max(maxBenign, ...core.incidents.map((i) => i.riskScore), 0);
    const nonInfo = core.anomalies.filter((a) => a.severity !== "info");
    if (firstAnomaly == null && nonInfo.length && (!truth.warningStartMs || t >= truth.warningStartMs)) firstAnomaly = Math.min(...nonInfo.map((a) => a.confirmedAtMs));
    const afterWarnStart = truth.warningStartMs != null && t >= truth.warningStartMs;
    if (firstWarn == null && lpAlert && afterWarnStart) firstWarn = t;
    if (firstIf == null && ifAlert && afterWarnStart) firstIf = t;
    if (firstStatic == null && stAlert && afterWarnStart) firstStatic = t;
    if (truth.rootCauseService) {
      for (const p of core.predictions) {
        if (p.status === "forecast" && p.withinHorizon && p.riskScore >= config.warningRiskThreshold && p.service === truth.rootCauseService && firstForecast == null) firstForecast = t;
      }
      for (const p of core.predictions) {
        if (p.status === "forecast" && p.withinHorizon && p.etaWindow && p.threshold != null) {
          fcAll.push({ issuedAt: t, from: p.etaWindow.fromMs, to: p.etaWindow.toMs, thr: p.threshold, svc: p.service, metric: p.metric });
        }
      }
      const inc = [...core.incidents].filter((i) => i.affectedServices.includes(truth.rootCauseService!)).sort((a, b) => b.businessPriority - a.businessPriority)[0];
      if (inc) {
        const rank = inc.hypotheses.map((h) => h.service);
        if (firstWarn === t && top1W == null) top1W = rank[0] === truth.rootCauseService;
        if (truth.onsetMs != null && t <= truth.onsetMs + store.windowMs && t >= truth.onsetMs) {
          top1O = rank[0] === truth.rootCauseService;
          top3O = rank.slice(0, 3).includes(truth.rootCauseService);
          topSvc = rank[0];
          topType = inc.hypotheses[0].type;
        }
      }
    }
  }
  const finalCore = coreAt(ctx, store.end);
  if (truth.hasIncident && truth.onsetMs != null && top1O == null) {
    top1O = false;
    top3O = false;
  }
  const finalInc = truth.rootCauseService ? finalCore.incidents.filter((i) => i.affectedServices.includes(truth.rootCauseService!)).sort((a, b) => b.businessPriority - a.businessPriority)[0] : undefined;
  if (finalInc && topType == null) {
    topType = finalInc.hypotheses[0].type;
    topSvc = finalInc.hypotheses[0].service;
  }
  const lead = (a: number | null) => (a != null && truth.onsetMs != null ? round((truth.onsetMs - a) / 60000, 1) : null);

  let issued = 0;
  let crossed = 0;
  let hits = 0;
  let intervalCovered = 0;
  const errs: number[] = [];
  const horizonMs = (config.forecastHorizonMinutes + config.windowMinutes) * 60000;
  for (const f of fcAll) {
    issued++;
    const feats = store.perService.get(f.svc)!;
    let actual: number | null = null;
    for (const fe of feats) {
      if (fe.endMs <= f.issuedAt) continue;
      const v = windowValue(fe, f.metric, config);
      if (v != null && v >= f.thr) {
        actual = fe.startMs + store.windowMs / 2;
        break;
      }
    }
    if (actual != null) {
      crossed++;
      errs.push(Math.abs(actual - f.from) / 60000);
      if (actual - f.issuedAt <= horizonMs) hits++;
      if (actual >= f.from - store.windowMs / 2 && actual <= f.to + store.windowMs / 2) intervalCovered++;
    }
  }

  const lpScore: DetectorScore = { confusion: lp, firstAlertMs: firstWarn, leadMin: lead(firstWarn), falseAlertSteps: lpFalse };
  const ifScore: DetectorScore = { confusion: ifc, firstAlertMs: firstIf, leadMin: lead(firstIf), falseAlertSteps: ifFalse };
  const stScore: DetectorScore = { confusion: st, firstAlertMs: firstStatic, leadMin: lead(firstStatic), falseAlertSteps: stFalse };
  return {
    scenarioId: truth.scenarioId, name, hasIncident: truth.hasIncident, benign: truth.benign, rootCause: truth.rootCauseService, rootCauseType: truth.rootCauseType,
    warningStartMs: truth.warningStartMs, onsetMs: truth.onsetMs, recoveryEndMs: truth.recoveryEndMs, firstAnomalyMs: firstAnomaly, detectionLeadMin: lead(firstAnomaly),
    logpulse: lpScore, isolationForest: ifScore, staticBaseline: stScore, warnedBeforeOnset: truth.onsetMs != null ? firstWarn != null && firstWarn <= truth.onsetMs : null,
    firstForecastMs: firstForecast, forecastLeadMin: lead(firstForecast), topService: topSvc, topType, rootTop1AtOnset: truth.hasIncident ? top1O : null, rootTop3AtOnset: truth.hasIncident ? top3O : null,
    rootTop1AtWarning: truth.hasIncident ? top1W ?? false : null, typeMatchesTruth: truth.hasIncident ? topType === truth.rootCauseType : null,
    rawAnomalies: finalCore.anomalies.filter((a) => a.severity !== "info").length, incidents: finalCore.incidents.length, maxRiskInBenign: truth.benign ? round(maxBenign, 1) : null,
    forecasts: { issued, crossed, hits, intervalCovered, maeMin: errs.length ? round(errs.reduce((a, b) => a + b, 0) / errs.length, 1) : null }, steps,
  };
}

function aggregateOf(list: ScenarioEval[], pick: (s: ScenarioEval) => DetectorScore): AggregateScore {
  const c: Confusion = { tp: 0, fp: 0, fn: 0, tn: 0 };
  list.forEach((s) => {
    const d = pick(s).confusion;
    c.tp += d.tp; c.fp += d.fp; c.fn += d.fn; c.tn += d.tn;
  });
  const inc = list.filter((s) => s.hasIncident);
  const leads = inc.map((s) => pick(s).leadMin).filter((x): x is number => x != null);
  const detected = inc.filter((s) => pick(s).firstAlertMs != null);
  return {
    ...score(c), confusion: c, incidentDetectionRate: inc.length ? detected.length / inc.length : null,
    warnedBeforeOnsetRate: inc.length ? inc.filter((s) => { const l = pick(s).leadMin; return l != null && l >= 0; }).length / inc.length : null,
    meanLeadMin: leads.length ? round(leads.reduce((a, b) => a + b, 0) / leads.length, 1) : null, medianLeadMin: leads.length ? round(median(leads), 1) : null,
    falseAlertsOnBenign: list.filter((s) => s.benign).reduce((a, s) => a + pick(s).falseAlertSteps, 0),
  };
}

export function aggregateEvaluation(
  list: ScenarioEval[],
  config: AnalysisConfig,
  contexts?: { ctx: PipelineContext; truth: GroundTruth }[],
): EvaluationResult {
  const inc = list.filter((s) => s.hasIncident);
  const f = list.reduce(
    (a, s) => ({
      issued: a.issued + s.forecasts.issued,
      crossed: a.crossed + s.forecasts.crossed,
      hits: a.hits + s.forecasts.hits,
      intervalCovered: a.intervalCovered + s.forecasts.intervalCovered,
    }),
    { issued: 0, crossed: 0, hits: 0, intervalCovered: 0 },
  );
  const maes = list.map((s) => s.forecasts.maeMin).filter((x): x is number => x != null);
  const raw = inc.reduce((a, s) => a + s.rawAnomalies, 0);
  const incs = inc.reduce((a, s) => a + s.incidents, 0);

  // Leave-One-Scenario-Out (LOSO) ML probability calibration with disjoint train/val scenarios (zero leakage)
  const calPreds: { prob: number; label: 0 | 1 }[] = [];
  const preOnsetPreds: { prob: number; label: 0 | 1 }[] = [];
  const horizonMs = config.forecastHorizonMinutes * 60000;
  const dependsOn = buildAdjacency(config.dependencies).dependsOn;

  if (contexts && contexts.length >= 3) {
    const perScenarioSamples = contexts.map(({ ctx, truth }) => ({
      id: truth.scenarioId,
      hasIncident: truth.hasIncident,
      ctx,
      truth,
      samples: buildSamplesFromStore(
        ctx.store,
        ctx.det,
        config,
        config.forecastHorizonMinutes,
        (svc, endMs) => isFailureWithinHorizon(truth, svc, endMs, horizonMs),
        truth.scenarioId,
        { anomaliesAt: (_w, endMs) => coreAt(ctx, endMs).anomalies },
      ),
    }));

    for (let i = 0; i < perScenarioSamples.length; i++) {
      const others = perScenarioSamples.filter((_, j) => j !== i);
      const incOthers = others.filter((o) => o.hasIncident);
      const valIds = new Set(incOthers.slice(-2).map((o) => o.id));
      const trainSamples: LabeledWindowSample[] = [];
      const valSamples: LabeledWindowSample[] = [];
      for (const o of others) {
        if (valIds.has(o.id)) valSamples.push(...o.samples);
        else trainSamples.push(...o.samples);
      }

      const model = trainCalibratedFailureModelSplit(trainSamples, valSamples, `LOSO excluding ${perScenarioSamples[i].id}`);
      if (!model.calibrated) continue;

      const target = perScenarioSamples[i];
      const baseW = Math.floor((target.ctx.store.baselineEndMs - target.ctx.store.start) / target.ctx.store.windowMs);
      const featCache: FeatureExtractCache = { dependsOn, defsByService: new Map(), slopeByKey: new Map() };

      for (let w = baseW; w < target.ctx.store.nWindows; w++) {
        const t = target.ctx.store.start + (w + 1) * target.ctx.store.windowMs;
        const c = coreAt(target.ctx, t);
        for (const svc of target.ctx.store.services) {
          const feat = extractCausalPredictionFeatures(target.ctx.store, target.ctx.det, c.anomalies, config, svc, w, config.forecastHorizonMinutes, featCache);
          if (!feat) continue;
          const p = predictFailureProbability(model, feat.features);
          if (p == null) continue;
          const pos = isFailureWithinHorizon(target.truth, svc, t, horizonMs);
          calPreds.push({ prob: p, label: pos ? 1 : 0 });
          if (!target.truth.hasIncident || (target.truth.onsetMs != null && t < target.truth.onsetMs)) {
            preOnsetPreds.push({ prob: p, label: pos ? 1 : 0 });
          }
        }
      }
    }
  }
  const calMetrics = computeCalibrationMetrics(calPreds);
  const preMetrics = computeCalibrationMetrics(preOnsetPreds);
  const loghub = LOGHUB_DATASETS.map((d) => evaluateLogHubDataset(d.id, config));

  return {
    runAt: new Date().toISOString(), configHash: "", configVersion: config.version, scenarios: list,
    aggregate: {
      scenarios: list.length, incidentScenarios: inc.length, benignScenarios: list.filter((s) => s.benign).length,
      logpulse: aggregateOf(list, (s) => s.logpulse),
      isolationForest: aggregateOf(list, (s) => s.isolationForest),
      staticBaseline: aggregateOf(list, (s) => s.staticBaseline),
      rootTop1: inc.length ? inc.filter((s) => s.rootTop1AtOnset).length / inc.length : null, rootTop3: inc.length ? inc.filter((s) => s.rootTop3AtOnset).length / inc.length : null,
      typeAccuracy: inc.length ? inc.filter((s) => s.typeMatchesTruth).length / inc.length : null, alertReduction: raw ? 1 - incs / raw : null,
      forecast: {
        issued: f.issued,
        crossed: f.crossed,
        hits: f.hits,
        hitRate: f.issued ? f.hits / f.issued : null,
        intervalCoverage: f.crossed ? round(f.intervalCovered / f.crossed, 4) : null,
        maeMin: maes.length ? round(maes.reduce((a, b) => a + b, 0) / maes.length, 1) : null,
      },
      calibration: {
        ...calMetrics,
        evaluatedWindows: calPreds.length,
        preOnsetBrierScore: preMetrics.brierScore,
        preOnsetEce: preMetrics.ece,
        preOnsetPrAuc: preMetrics.prAuc,
        preOnsetWindows: preOnsetPreds.length,
        protocol: "Leave-One-Scenario-Out (LOSO) Logistic Regression + Disjoint Validation Platt Scaling",
      },
    },
    loghub,
    notes: [
      `Chronological protocol: the leading baseline period fits statistical baselines and Isolation Forest trees; every subsequent step is evaluated causally using only windows completed at or before that timestamp.`,
      `Future-horizon probability label: positive iff failure onset occurs within (t, t + ${config.forecastHorizonMinutes} min] or is active before recoveryEndMs (never positive after recovery). Pre-onset calibration is also reported separately on t < onsetMs.`,
      "Calibrated probabilities are strictly suppressed (null) whenever training or independent validation partitions lack sufficient positive/negative samples.",
      `Static baseline: alert when any service breaches fixed limits (error rate ≥5%, CPU/memory/disk ≥90%, pool ≥95%, queue ≥3000, latency ≥1000 ms).`,
      "Real-world LogHub evaluation uses authentic bundled datasets in data/loghub/ (HDFS_2k + anomaly_label.csv, BGL 2005-06-08 contiguous day, OpenStack_abnormal + anomaly_labels.txt) with strict chronological 50%/20%/30% train/val/test partitions.",
    ],
  };
}
