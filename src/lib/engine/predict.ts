/**
 * Predictive Risk Agent.
 * - Explainable, configurable heuristic risk score (0-100). NOT a calibrated probability.
 * - Threshold-crossing forecasts using Theil-Sen robust trend extrapolation with quartile-slope uncertainty.
 * - Returns "insufficient data" / "unstable trend" rather than inventing a forecast.
 */
import type {
  Anomaly, AnalysisConfig, Evidence, HypothesisType, Incident, Prediction, RiskClass, RiskFactorContribution, ServiceRisk,
} from "./types";
import { availableWindows, windowValue, type FeatureStore } from "./features";
import { SEV_RANK, metricDefs, METRIC_LABEL, fmtMetric, type Detection } from "./detect";
import { buildAdjacency, serviceConfig, TIER_WEIGHT, transitive } from "./topology";
import { clamp, round, theilSen } from "./util";
import {
  calibrationInfo, extractCausalPredictionFeatures, predictFailureProbability, trendResidualBand,
  type FeatureExtractCache, type TrainedFailureModel,
} from "./ml-predict";

export function riskClassOf(score: number, config: AnalysisConfig): RiskClass {
  const t = config.riskThresholds;
  return score >= t.critical ? "critical" : score >= t.high ? "high" : score >= t.moderate ? "moderate" : "low";
}

const SIGNATURES: { type: HypothesisType; metrics: string[] }[] = [
  { type: "memory_leak", metrics: ["memory_usage", "gc_pause_ms", "response_time", "timeout_count"] },
  { type: "connection_pool_exhaustion", metrics: ["connection_pool_usage", "response_time", "timeout_count", "cpu_usage"] },
  { type: "disk_exhaustion", metrics: ["disk_usage", "response_time", "error_rate"] },
  { type: "queue_backlog", metrics: ["queue_depth", "response_time", "cpu_usage"] },
  { type: "cascading_failure", metrics: ["error_rate", "retry_count", "queue_depth", "novel_templates", "response_time"] },
  { type: "deployment_regression", metrics: ["novel_templates", "error_rate", "response_time"] },
  { type: "dependency_degradation", metrics: ["response_time", "cpu_usage", "error_rate", "timeout_count"] },
];

const FORECAST_METRICS: { key: string; category: string }[] = [
  { key: "memory_usage", category: "Memory exhaustion" },
  { key: "gc_pause_ms", category: "GC pressure / heap exhaustion" },
  { key: "disk_usage", category: "Disk exhaustion" },
  { key: "connection_pool_usage", category: "Connection pool exhaustion" },
  { key: "queue_depth", category: "Queue saturation" },
  { key: "response_time", category: "Latency SLO breach" },
  { key: "error_rate", category: "Error-rate breach" },
  { key: "cpu_usage", category: "CPU saturation" },
];

export interface PredictOutput {
  risks: Map<string, ServiceRisk>;
  predictions: Prediction[];
  evidence: Record<string, Evidence>;
  lastData: Map<string, number | null>;
}

function lastSeries(store: FeatureStore, config: AnalysisConfig, service: string, key: string, availW: number, n: number) {
  const feats = store.perService.get(service);
  if (!feats) return [];
  const out: { t: number; v: number }[] = [];
  for (let w = availW - 1; w >= 0 && out.length < n; w--) {
    const v = windowValue(feats[w], key, config);
    if (v != null) out.unshift({ t: feats[w].startMs + store.windowMs / 2, v });
    else if (out.length) break; // gap: stop to keep the series contiguous
  }
  return out;
}

export function predict(
  store: FeatureStore,
  det: Detection,
  anomalies: Anomaly[],
  incidents: Incident[],
  config: AnalysisConfig,
  asOf: number,
  horizon: number,
  failureModel?: TrainedFailureModel | null,
): PredictOutput {
  const availW = availableWindows(store, asOf);
  const availEnd = store.start + availW * store.windowMs;
  const baselineReady = availEnd > store.baselineEndMs;
  const { dependents, dependsOn } = buildAdjacency(config.dependencies);
  const active = anomalies.filter((a) => a.ongoing && a.severity !== "info");
  const risks = new Map<string, ServiceRisk>();
  const lastData = new Map<string, number | null>();
  const evidence: Record<string, Evidence> = {};
  const wsum = Object.values(config.riskWeights).reduce((a, b) => a + b, 0);
  const slopeCache = new Map<string, ReturnType<typeof theilSen>>();
  const defsCache = new Map<string, ReturnType<typeof metricDefs>>();
  const getDefs = (svc: string) => {
    let d = defsCache.get(svc);
    if (!d) {
      d = metricDefs(config, svc);
      defsCache.set(svc, d);
    }
    return d;
  };
  const featCache: FeatureExtractCache = { dependsOn, defsByService: defsCache, slopeByKey: slopeCache };

  for (const service of store.services) {
    const feats = store.perService.get(service)!;
    const slo = serviceConfig(config, service);
    const mine = active.filter((a) => a.service === service);
    let lastW = -1;
    for (let w = availW - 1; w >= 0; w--) if (feats[w].total > 0) { lastW = w; break; }
    lastData.set(service, lastW >= 0 ? feats[lastW].endMs : null);
    const notes: string[] = [];
    const baselineKeys = [...det.baselines.keys()].filter((k) => k.startsWith(`${service}|`)).length;
    let sufficiency: ServiceRisk["dataSufficiency"] = "sufficient";
    if (!baselineReady || baselineKeys === 0 || lastW < 0) {
      sufficiency = "insufficient";
      notes.push(!baselineReady ? "Baseline period still being learned; no risk estimate yet." : "No usable baseline or telemetry for this service.");
    } else if (baselineKeys < 3 || availW - 1 - lastW > 2) {
      sufficiency = "limited";
      notes.push(availW - 1 - lastW > 2 ? "Telemetry for this service is stale relative to the analysis time." : "Few metrics with a usable baseline.");
    }
    if (sufficiency === "insufficient") {
      risks.set(service, {
        service,
        score: 0,
        riskClass: "low",
        factors: [],
        evidenceStrength: 0,
        failureProbability: null,
        dataSufficiency: sufficiency,
        missingTelemetryRatio: 1,
        notes,
      });
      continue;
    }

    const severity = mine.length ? Math.max(...mine.map((a) => SEV_RANK[a.severity])) / 4 : 0;
    const persistence = mine.length ? clamp((availEnd - Math.min(...mine.map((a) => a.startMs))) / (30 * 60000)) : 0;

    // pressure
    const errV = lastW >= 0 ? feats[lastW].metrics.error_rate?.mean ?? null : null;
    const rtV = lastW >= 0 ? feats[lastW].metrics.response_time?.mean ?? null : null;
    const errP = errV != null ? clamp(errV / (3 * slo.sloErrorRate)) : 0;
    const rtBase = det.baselines.get(`${service}|response_time`)?.med ?? 0;
    const latP = rtV != null && rtV > rtBase * 1.3 ? clamp((rtV - 0.5 * slo.sloLatencyMs) / (1.5 * slo.sloLatencyMs)) : 0;
    const pressure = Math.max(errP, latP);

    // deterioration
    let det_ = 0;
    let detNote = "No metric is trending toward its limit.";
    for (const fm of FORECAST_METRICS) {
      const b = det.baselines.get(`${service}|${fm.key}`);
      const def = getDefs(service).find((d) => d.key === fm.key);
      if (!b || !def?.crit) continue;
      const s = lastSeries(store, config, service, fm.key, availW, config.forecastWindows);
      if (s.length < config.forecastWindows) continue;
      const cur = s[s.length - 1].v;
      const progress = clamp((cur - b.med) / (def.crit - b.med || 1));
      const isActive = mine.some((a) => a.metric === fm.key);
      if (progress < 0.12 && !isActive) continue;
      const ck = `${service}|${fm.key}|${availW}`;
      let fit = slopeCache.get(ck);
      if (fit === undefined) {
        fit = theilSen(s.map((p) => p.t / 60000), s.map((p) => p.v));
        slopeCache.set(ck, fit);
      }
      if (!fit || fit.consistency < 0.7 || fit.slope <= 0) continue;
      const proj = clamp((cur + fit.slope * horizon - b.med) / (def.crit - b.med || 1));
      const val = 0.4 * progress + 0.6 * proj;
      if (val > det_) {
        det_ = val;
        detNote = `${METRIC_LABEL[fm.key]} is ${fmtMetric(fm.key, cur)} and rising ${fmtMetric(fm.key, Math.abs(fit.slope) * 10).replace(/ ms| msgs|%|/g, "")} per 10 min; projected ${Math.round(proj * 100)}% of the way to its limit within ${horizon} min.`;
      }
    }

    // dependency impact
    const tw = TIER_WEIGHT[slo.tier];
    let depImpact = 0;
    let depNote = "No active anomalies on this service or its dependencies.";
    if (mine.length) {
      const deps = [...transitive(service, dependents)];
      const aff = deps.filter((d) => active.some((a) => a.service === d));
      const frac = deps.length ? aff.length / deps.length : 0;
      depImpact = tw * (0.4 + 0.6 * frac);
      depNote = `Tier ${slo.tier} service; ${aff.length} of ${deps.length} dependent services also abnormal.`;
    } else {
      const sevDep = Math.max(0, ...[...(dependsOn.get(service) ?? [])].map((d) => Math.max(0, ...active.filter((a) => a.service === d).map((a) => SEV_RANK[a.severity] / 4))));
      if (sevDep > 0) {
        depImpact = 0.4 * sevDep * tw + 0.05;
        depNote = "A dependency is abnormal; this service is potentially exposed (not yet observed as affected).";
      }
    }

    // similarity with rule-based signature library
    const myMetrics = new Set(mine.map((a) => a.metric));
    let sim = 0;
    let simType = "";
    if (myMetrics.size) {
      for (const sg of SIGNATURES) {
        const inter = sg.metrics.filter((m) => myMetrics.has(m)).length;
        const j = inter / (new Set([...sg.metrics, ...myMetrics]).size);
        if (j > sim) {
          sim = j;
          simType = sg.type;
        }
      }
    }
    const W = config.riskWeights;
    const raw: [keyof typeof W, string, number, string][] = [
      ["anomalySeverity", "Anomaly severity", severity, mine.length ? `${mine.length} active anomalies; worst: ${mine.reduce((a, b) => (SEV_RANK[b.severity] > SEV_RANK[a.severity] ? b : a)).severity}.` : "No active anomalies."],
      ["deterioration", "Deterioration trend", det_, detNote],
      ["persistence", "Persistence", persistence, mine.length ? `Abnormal for ${Math.round((availEnd - Math.min(...mine.map((a) => a.startMs))) / 60000)} min (saturates at 30 min).` : "Not persistent."],
      ["dependencyImpact", "Dependency impact", depImpact, depNote],
      ["pressure", "Error & latency pressure", pressure, `Error rate ${errV != null ? fmtMetric("error_rate", errV) : "n/a"} (SLO ${(slo.sloErrorRate * 100).toFixed(1)}%), latency ${rtV != null ? fmtMetric("response_time", rtV) : "n/a"} (SLO ${slo.sloLatencyMs} ms).`],
      ["similarity", "Failure-signature similarity", sim, simType ? `Resembles the rule-based "${simType.replace(/_/g, " ")}" signature (Jaccard ${sim.toFixed(2)}). Signature library is hand-written, not learned.` : "No signature match."],
    ];
    const factors: RiskFactorContribution[] = raw.map(([key, name, value, note]) => ({ key, name, weight: round((W[key] / wsum) * 100, 1), value: round(value, 3), contribution: round((W[key] / wsum) * value * 100, 1), note }));
    const score = round(factors.reduce((a, f) => a + f.contribution, 0), 1);
    const kinds = new Set(mine.flatMap((a) => a.evidenceIds.map((e) => (e.endsWith("-logs") ? "logs" : "metrics"))));
    const strength = Math.round(100 * (0.4 * clamp(kinds.size / 2) + 0.3 * persistence + 0.3 * (sufficiency === "sufficient" ? 1 : 0.5)));
    const mlFeat = extractCausalPredictionFeatures(store, det, anomalies, config, service, lastW, horizon, featCache);
    const failureProbability = failureModel && mlFeat ? predictFailureProbability(failureModel, mlFeat.features) : null;
    const probabilityCalibration = failureModel ? calibrationInfo(failureModel) : undefined;
    risks.set(service, {
      service,
      score,
      riskClass: riskClassOf(score, config),
      factors,
      evidenceStrength: mine.length ? strength : 0,
      failureProbability,
      probabilityCalibration,
      dataSufficiency: sufficiency,
      missingTelemetryRatio: mlFeat?.missingRatio ?? 0,
      notes,
    });
  }

  // ---- threshold-crossing forecasts
  const predictions: Prediction[] = [];
  const incidentOf = (svc: string) => incidents.find((i) => i.affectedServices.includes(svc))?.id;
  for (const service of store.services) {
    const risk = risks.get(service)!;
    if (risk.dataSufficiency === "insufficient") continue;
    const mineActive = active.filter((a) => a.service === service);
    for (const fm of FORECAST_METRICS) {
      const b = det.baselines.get(`${service}|${fm.key}`);
      const def = getDefs(service).find((d) => d.key === fm.key);
      if (!b || !def?.crit) continue;
      const activeOnMetric = mineActive.some((a) => a.metric === fm.key);
      const s = lastSeries(store, config, service, fm.key, availW, config.forecastWindows);
      const cur = s.length ? s[s.length - 1].v : null;
      const relevant = activeOnMetric || (cur != null && (cur - b.med) / (def.crit - b.med || 1) >= 0.25);
      if (!relevant) continue;
      // Do not forecast for services whose overall risk is low and which have no active anomaly on this metric
      // (e.g. benign proportional load growth): avoids extrapolating healthy ramps into alarms.
      if (!activeOnMetric && risk.score < config.riskThresholds.moderate) continue;
      const thr = def.crit;
      const base: Omit<Prediction, "status" | "etaWindow" | "withinHorizon" | "uncertainty" | "slopePerMin" | "series" | "projection" | "dataSufficiency"> = {
        id: `pred-${service}-${fm.key}`, service, category: fm.category, metric: fm.key, riskScore: risk.score, riskClass: risk.riskClass, failureProbability: risk.failureProbability, horizonMinutes: horizon, threshold: thr, current: cur,
        contributingFactors: risk.factors.slice().sort((x, y) => y.contribution - x.contribution).slice(0, 3).map((f) => `${f.name}: +${f.contribution} pts — ${f.note}`),
        evidenceIds: mineActive.filter((a) => a.metric === fm.key).flatMap((a) => a.evidenceIds), method: "Theil-Sen robust linear trend + residual conformal band; calibrated probability via Logistic+Platt", incidentId: incidentOf(service),
      };
      const series = s.map((p) => ({ t: p.t, v: round(p.v, 3) }));
      if (s.length < config.forecastWindows || cur == null) {
        predictions.push({ ...base, status: "insufficient_data", etaWindow: null, withinHorizon: false, uncertainty: `Need ${config.forecastWindows} contiguous windows; have ${s.length}.`, slopePerMin: null, series, projection: [], dataSufficiency: "insufficient" });
        continue;
      }
      const fit = theilSen(s.map((p) => p.t / 60000), s.map((p) => p.v));
      if (cur >= thr) {
        predictions.push({ ...base, status: "threshold_crossed", etaWindow: null, withinHorizon: true, uncertainty: "Threshold already crossed (threshold crossing is not necessarily an outage).", slopePerMin: fit?.slope ?? null, series, projection: [], dataSufficiency: risk.dataSufficiency });
        continue;
      }
      if (!fit || fit.consistency < 0.7) {
        predictions.push({ ...base, status: "unstable_trend", etaWindow: null, withinHorizon: false, uncertainty: "Trend is not monotonic enough to extrapolate; ETA suppressed.", slopePerMin: fit?.slope ?? null, series, projection: [], dataSufficiency: risk.dataSufficiency });
        continue;
      }
      if (fit.slope <= 0) continue; // improving or flat
      const now = availEnd;
      const resBand = trendResidualBand(s.map((p) => p.t / 60000), s.map((p) => p.v), fit.slope, fit.intercept);
      const etaMid = (thr - cur) / fit.slope;
      const rawLo = fit.slopeHi > 0 ? Math.max(0, (thr - (cur + resBand * 0.5)) / fit.slopeHi) : etaMid;
      const rawHi = fit.slopeLo > 0 ? (thr - Math.max(0, cur - resBand * 0.5)) / fit.slopeLo : 1440;
      const etaLo = Math.min(rawLo, etaMid);
      const etaHi = Math.max(rawHi, etaMid);
      const hi = Math.min(etaHi, 1440);
      const span = Math.min(Math.max(etaHi < 1440 ? etaHi * 1.1 : horizon * 2, horizon), 240);
      const proj: Prediction["projection"] = [];
      for (let dt = 0; dt <= span; dt += Math.max(5, Math.round(span / 24))) {
        const midVal = cur + fit.slope * dt;
        const loVal = Math.min(midVal, cur + fit.slopeLo * dt - resBand);
        const hiVal = Math.max(midVal, cur + fit.slopeHi * dt + resBand);
        proj.push({ t: now + dt * 60000, v: round(midVal, 3), lo: round(loVal, 3), hi: round(hiVal, 3) });
      }
      const within = etaLo <= horizon;
      const fId = `ev-forecast-${service}-${fm.key}`;
      evidence[fId] = {
        id: fId, kind: "forecast", title: `Trend forecast · ${service} ${METRIC_LABEL[fm.key]}`, service, metric: fm.key, series, window: { start: s[0].t, end: s[s.length - 1].t }, eventIds: [],
        summary: `Last ${s.length} windows: ${fmtMetric(fm.key, s[0].v)} → ${fmtMetric(fm.key, cur)} (slope ${fit.slope.toPrecision(3)}/min, trend consistency ${(fit.consistency * 100).toFixed(0)}%). Limit ${fmtMetric(fm.key, thr)} reached in ~${Math.round(etaMid)} min (range ${Math.round(etaLo)}–${etaHi >= 1440 ? ">24h" : Math.round(etaHi)} min).`,
      };
      predictions.push({
        ...base, evidenceIds: [...base.evidenceIds, fId], status: "forecast", etaWindow: { fromMs: now + etaLo * 60000, toMs: now + hi * 60000 }, withinHorizon: within, slopePerMin: fit.slope,
        uncertainty: `ETA ≈ ${Math.round(etaMid)} min (plausible ${Math.round(etaLo)}–${etaHi >= 1440 ? "unbounded" : Math.round(etaHi)} min) based on ${s.length} windows. Reaching the threshold ≠ outage.`,
        series, projection: proj, dataSufficiency: risk.dataSufficiency,
      });
    }
  }
  predictions.sort((a, b) => b.riskScore - a.riskScore || (a.etaWindow?.fromMs ?? Infinity) - (b.etaWindow?.fromMs ?? Infinity));

  // ---- fold results into incidents
  for (const inc of incidents) {
    const rs = inc.affectedServices.map((s) => risks.get(s)).filter((r): r is ServiceRisk => !!r);
    inc.riskScore = rs.length ? Math.max(...rs.map((r) => r.score)) : 0;
    inc.riskClass = riskClassOf(inc.riskScore, config);
    const probs = rs.map((r) => r.failureProbability).filter((p): p is number => p != null);
    inc.failureProbability = probs.length ? Math.max(...probs) : null;
    const tierW = Math.max(...inc.affectedServices.map((s) => TIER_WEIGHT[serviceConfig(config, s).tier]));
    inc.businessPriority = round(0.7 * inc.riskScore + 30 * tierW, 1);
    const preds = predictions.filter((p) => inc.affectedServices.includes(p.service) && p.status === "forecast" && p.withinHorizon && p.etaWindow);
    if (preds.length) {
      const p = preds.sort((a, b) => a.etaWindow!.fromMs - b.etaWindow!.fromMs)[0];
      inc.predictedWindow = { fromMs: p.etaWindow!.fromMs, toMs: p.etaWindow!.toMs, service: p.service, metric: p.metric };
      if (inc.phase === "emerging") inc.phase = "predicted";
    }
  }
  return { risks, predictions, evidence, lastData };
}
