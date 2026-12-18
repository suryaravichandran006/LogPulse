/**
 * Evaluation module. Replays each scenario chronologically; at every step the analytics only see
 * data from windows completed at that time. Ground truth is used here ONLY for scoring.
 * Compares LogPulse hybrid detection with a naive static-threshold baseline. Results are computed,
 * never hardcoded - including cases where the simple baseline performs as well or better.
 */
import type { AnalysisConfig, GroundTruth } from "./types";
import { coreAt, type PipelineContext } from "./orchestrator";
import { windowValue } from "./features";
import { buildSamplesFromStore, computeCalibrationMetrics, extractCausalPredictionFeatures, predictFailureProbability, trainCalibratedFailureModel, type LabeledWindowSample } from "./ml-predict";
import { evaluateLogHubDataset, LOGHUB_DATASETS, type LogHubDatasetEval } from "./loghub";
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
  forecasts: { issued: number; crossed: number; hits: number; maeMin: number | null };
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
    forecast: { issued: number; crossed: number; hits: number; hitRate: number | null; maeMin: number | null };
    calibration: {
      brierScore: number | null;
      ece: number | null;
      logLoss: number | null;
      prAuc: number | null;
      evaluatedWindows: number;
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
  const fcAll: { issuedAt: number; from: number; thr: number; svc: string; metric: string }[] = [];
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
        if (p.status === "forecast" && p.withinHorizon && p.etaWindow && p.threshold != null) fcAll.push({ issuedAt: t, from: p.etaWindow.fromMs, thr: p.threshold, svc: p.service, metric: p.metric });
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

  // Forecast horizon performance: every forecast that claimed a threshold crossing within the horizon is
  // checked against what actually happened afterwards (threshold crossed within horizon + one window?).
  let issued = 0;
  let crossed = 0;
  let hits = 0;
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
    forecasts: { issued, crossed, hits, maeMin: errs.length ? round(errs.reduce((a, b) => a + b, 0) / errs.length, 1) : null }, steps,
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
  const f = list.reduce((a, s) => ({ issued: a.issued + s.forecasts.issued, crossed: a.crossed + s.forecasts.crossed, hits: a.hits + s.forecasts.hits }), { issued: 0, crossed: 0, hits: 0 });
  const maes = list.map((s) => s.forecasts.maeMin).filter((x): x is number => x != null);
  const raw = inc.reduce((a, s) => a + s.rawAnomalies, 0);
  const incs = inc.reduce((a, s) => a + s.incidents, 0);

  // Leave-One-Scenario-Out (LOSO) ML probability calibration across contexts (zero leakage)
  const calPreds: { prob: number; label: 0 | 1 }[] = [];
  if (contexts && contexts.length >= 2) {
    const perScenarioSamples = contexts.map(({ ctx, truth }) => {
      const endCore = coreAt(ctx, ctx.store.end);
      return {
        id: truth.scenarioId,
        ctx,
        truth,
        samples: buildSamplesFromStore(
          ctx.store,
          ctx.det,
          endCore.anomalies,
          config,
          config.forecastHorizonMinutes,
          (svc, endMs) =>
            truth.hasIncident &&
            truth.warningStartMs != null &&
            truth.recoveryEndMs != null &&
            truth.affectedServices.includes(svc) &&
            endMs > truth.warningStartMs &&
            endMs <= truth.recoveryEndMs + config.forecastHorizonMinutes * 60000,
          truth.scenarioId,
        ),
      };
    });
    for (let i = 0; i < perScenarioSamples.length; i++) {
      const trainSamples: LabeledWindowSample[] = [];
      for (let j = 0; j < perScenarioSamples.length; j++) {
        if (i !== j) trainSamples.push(...perScenarioSamples[j].samples);
      }
      const model = trainCalibratedFailureModel(trainSamples, `LOSO excluding ${perScenarioSamples[i].id}`);
      const target = perScenarioSamples[i];
      const baseW = Math.floor((target.ctx.store.baselineEndMs - target.ctx.store.start) / target.ctx.store.windowMs);
      for (let w = baseW; w < target.ctx.store.nWindows; w++) {
        const t = target.ctx.store.start + (w + 1) * target.ctx.store.windowMs;
        const c = coreAt(target.ctx, t);
        for (const svc of target.ctx.store.services) {
          const feat = extractCausalPredictionFeatures(target.ctx.store, target.ctx.det, c.anomalies, config, svc, w, config.forecastHorizonMinutes);
          if (!feat) continue;
          const pos =
            target.truth.hasIncident &&
            target.truth.warningStartMs != null &&
            target.truth.recoveryEndMs != null &&
            target.truth.affectedServices.includes(svc) &&
            t > target.truth.warningStartMs &&
            t <= target.truth.recoveryEndMs + config.forecastHorizonMinutes * 60000;
          calPreds.push({ prob: predictFailureProbability(model, feat.features), label: pos ? 1 : 0 });
        }
      }
    }
  }
  const calMetrics = computeCalibrationMetrics(calPreds);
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
      forecast: { ...f, hitRate: f.issued ? f.hits / f.issued : null, maeMin: maes.length ? round(maes.reduce((a, b) => a + b, 0) / maes.length, 1) : null },
      calibration: {
        ...calMetrics,
        evaluatedWindows: calPreds.length,
        protocol: "Leave-One-Scenario-Out (LOSO) Logistic Regression + Platt Scaling",
      },
    },
    loghub,
    notes: [
      `Chronological protocol: the first ${config.baselineMinutes} minutes of each scenario fit statistical baselines and Isolation Forest trees (training); every later ${config.windowMinutes}-minute step is evaluated using only data completed at that time (test).`,
      `Step labels: a step is positive if its window overlaps [warning start, recovery end] of the labelled incident; benign scenarios have no positive steps. An alert is any incident candidate with risk ≥ ${config.warningRiskThreshold}.`,
      "Sub-threshold early deviations cannot be detected by any method, so step-level recall is expected to be below 100%.",
      `Static baseline: alert when any service breaches fixed limits (error rate ≥5%, CPU/memory/disk ≥90%, pool ≥95%, queue ≥3000, latency ≥1000 ms).`,
      "Calibrated failure probabilities (0–100%) are evaluated via Leave-One-Scenario-Out cross-validation (synthetic) and strict chronological 50%/20%/30% train/val/test splits (LogHub HDFS, BGL, OpenStack), and are kept separate from heuristic 0–100 risk scores.",
      "Sample size for synthetic scenarios is 8 seeded scenarios; LogHub evaluations use reproducible schema-matched traces unless full external LogHub files are uploaded. Results demonstrate mechanics and comparative behavior, not guaranteed production accuracy.",
    ],
  };
}
