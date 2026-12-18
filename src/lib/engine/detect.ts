/**
 * Log Intelligence Agent - baseline modelling and anomaly detection.
 *
 * Methods: robust z-score (median/MAD with scale floors for zero-variance safety),
 * load-normalised residuals (OLS fit of metric vs request_rate on the baseline period),
 * persistence-based episode grouping, and frequency-based template novelty.
 * All state is causal: a window is only inspected once it is complete, and the baseline is
 * fit exclusively on the leading baseline period.
 */
import type { Anomaly, AnomalyCategory, AnomalySeverity, AnalysisConfig, BenignNote, Evidence } from "./types";
import { availableWindows, eventsInRange, windowValue, type FeatureStore } from "./features";
import { mad, median, ols, round, robustZ } from "./util";
import { serviceConfig } from "./topology";
import { runMlDetection, type MlDetectionModel } from "./ml-detect";

export interface MetricDef {
  key: string;
  label: string;
  category: AnomalyCategory;
  dir: "up" | "down";
  minAbs: number;
  minRel?: number;
  scaleFloor: (med: number) => number;
  warn?: number;
  crit?: number;
  loadNormalized?: boolean;
  minLevel?: number;
  derived?: boolean;
}

export const METRIC_LABEL: Record<string, string> = {
  error_rate: "error rate", error_log_ratio: "error-log ratio", response_time: "response time", p95_duration: "p95 duration", memory_usage: "memory usage",
  disk_usage: "disk usage", connection_pool_usage: "connection pool usage", cpu_usage: "CPU usage", queue_depth: "queue depth",
  gc_pause_ms: "GC pause", request_rate: "request rate", timeout_count: "timeout count", retry_count: "retry count",
  restart_count: "restart count", novel_templates: "novel error templates",
};

export function fmtMetric(key: string, v: number): string {
  if (key === "error_rate" || key === "error_log_ratio") return `${(v * 100).toFixed(1)}%`;
  if (key === "memory_usage" || key === "disk_usage" || key === "connection_pool_usage" || key === "cpu_usage") return `${v.toFixed(1)}%`;
  if (key === "response_time" || key === "p95_duration" || key === "gc_pause_ms") return `${v.toFixed(v < 10 ? 1 : 0)} ms`;
  if (key === "request_rate") return `${v.toFixed(0)} req/s`;
  if (key === "queue_depth") return `${v.toFixed(0)} msgs`;
  return v.toFixed(v < 10 ? 1 : 0);
}

export function metricDefs(config: AnalysisConfig, service: string): MetricDef[] {
  const slo = serviceConfig(config, service).sloLatencyMs;
  const k = config.windowMinutes / 5;
  const absScale = 1.5 - 0.1 * config.sensitivity;
  const a = (v: number) => v * absScale;
  return [
    { key: "error_rate", label: "error rate", category: "error_burst", dir: "up", minAbs: a(0.02), scaleFloor: () => 0.004, warn: 0.05, crit: 0.15 },
    { key: "error_log_ratio", label: "error-log ratio", category: "error_burst", dir: "up", minAbs: a(0.1), scaleFloor: () => 0.03, warn: 0.3, crit: 0.6, derived: true },
    { key: "response_time", label: "response time", category: "latency_degradation", dir: "up", minAbs: a(Math.max(1, 0.1 * slo)), minRel: a(0.5), scaleFloor: (m) => Math.max(0.05 * m, 0.01 * slo), warn: slo, crit: 2 * slo },
    { key: "p95_duration", label: "p95 duration", category: "latency_degradation", dir: "up", minAbs: a(Math.max(50, 0.25 * slo)), minRel: a(0.45), scaleFloor: (m) => Math.max(0.05 * m, 0.02 * slo) },
    { key: "memory_usage", label: "memory usage", category: "memory_growth", dir: "up", minAbs: a(8), scaleFloor: () => 1, warn: 85, crit: 93 },
    { key: "gc_pause_ms", label: "GC pause", category: "memory_growth", dir: "up", minAbs: a(60), scaleFloor: () => 5, warn: 200, crit: 400 },
    { key: "disk_usage", label: "disk usage", category: "resource_saturation", dir: "up", minAbs: a(6), scaleFloor: () => 0.5, warn: 85, crit: 93 },
    { key: "connection_pool_usage", label: "connection pool usage", category: "resource_saturation", dir: "up", minAbs: a(12), scaleFloor: () => 2, warn: 85, crit: 95, loadNormalized: true },
    { key: "cpu_usage", label: "CPU usage", category: "resource_saturation", dir: "up", minAbs: a(15), scaleFloor: () => 3, warn: 85, crit: 95, loadNormalized: true, minLevel: 70 },
    { key: "queue_depth", label: "queue depth", category: "queue_accumulation", dir: "up", minAbs: a(100), scaleFloor: () => 15, warn: 1500, crit: 3500 },
    { key: "request_rate", label: "request rate", category: "traffic_surge", dir: "up", minAbs: 0, minRel: 0.6, scaleFloor: (m) => Math.max(0.05 * m, 0.5) },
    { key: "request_rate", label: "request rate", category: "throughput_collapse", dir: "down", minAbs: 0, minRel: 0.5, scaleFloor: (m) => Math.max(0.05 * m, 0.5) },
    { key: "timeout_count", label: "timeout count", category: "dependency_failure", dir: "up", minAbs: a(3) * k, scaleFloor: () => 0.8 * Math.sqrt(k), warn: 10 * k, crit: 25 * k, derived: true },
    { key: "retry_count", label: "retry count", category: "retry_storm", dir: "up", minAbs: a(3) * k, scaleFloor: () => 0.8 * Math.sqrt(k), warn: 8 * k, crit: 20 * k, derived: true },
    { key: "restart_count", label: "restart count", category: "service_instability", dir: "up", minAbs: 1, scaleFloor: () => 0.15, warn: 1, crit: 2, derived: true },
  ];
}

export interface Baseline {
  service: string;
  key: string;
  n: number;
  med: number;
  mad: number;
  model: { a: number; b: number } | null;
  resCenter: number;
  xMed: number;
}

export interface Flag {
  service: string;
  key: string;
  category: AnomalyCategory;
  dir: "up" | "down";
  w: number;
  startMs: number;
  endMs: number;
  value: number;
  expected: number;
  z: number;
  crit: boolean;
}

export interface Detection {
  baselines: Map<string, Baseline>;
  flags: Flag[];
  skipped: { service: string; key: string; reason: string }[];
  baselineWindows: number;
  ml: MlDetectionModel;
  buildMs: number;
}

export const SEV_RANK: Record<AnomalySeverity, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

function expectedFor(b: Baseline, x: number | null): number {
  if (b.model && x != null) return b.model.a + b.model.b * x + b.resCenter;
  return b.med;
}

export function detect(store: FeatureStore, config: AnalysisConfig): Detection {
  const t0 = performance.now();
  const baselines = new Map<string, Baseline>();
  const flags: Flag[] = [];
  const skipped: Detection["skipped"] = [];
  const zThr = 6.5 - 0.5 * config.sensitivity;
  const baselineWindows = store.perService.size ? Math.floor((store.baselineEndMs - store.start) / store.windowMs) : 0;

  for (const service of store.services) {
    const feats = store.perService.get(service)!;
    const defs = metricDefs(config, service);
    const hasErrRate = feats.slice(0, baselineWindows).filter((f) => f.metrics.error_rate).length >= config.minBaselineWindows;
    for (const def of defs) {
      if (def.key === "error_log_ratio" && hasErrRate) continue;
      const bkey = `${service}|${def.key}`;
      if (!baselines.has(bkey)) {
        const ys: number[] = [];
        const xs: number[] = [];
        let xsOk = true;
        for (let w = 0; w < baselineWindows && w < feats.length; w++) {
          const v = windowValue(feats[w], def.key, config);
          if (v == null) continue;
          ys.push(v);
          const x = feats[w].metrics.request_rate?.mean;
          if (x == null) xsOk = false;
          else xs.push(x);
        }
        if (ys.length < config.minBaselineWindows) {
          if (ys.length > 0 || def.key === "response_time") skipped.push({ service, key: def.key, reason: `insufficient baseline (${ys.length} of ${config.minBaselineWindows} windows)` });
          continue;
        }
        const med = median(ys);
        let model: Baseline["model"] = null;
        let resCenter = 0;
        let resMad = mad(ys, med);
        const xMed = xs.length ? median(xs) : 0;
        if (def.loadNormalized && xsOk && xs.length === ys.length) {
          const cv = xMed > 0 ? Math.sqrt(xs.reduce((s, x) => s + (x - xMed) ** 2, 0) / xs.length) / xMed : 0;
          const fit = cv > 0.02 ? ols(xs, ys) : null;
          if (fit && fit.b >= 0) {
            model = fit;
            const res = ys.map((y, i) => y - (fit.a + fit.b * xs[i]));
            resCenter = median(res);
            resMad = mad(res, resCenter);
          }
        }
        baselines.set(bkey, { service, key: def.key, n: ys.length, med, mad: resMad, model, resCenter, xMed });
      }
      const b = baselines.get(bkey)!;
      const floor = def.scaleFloor(b.med);
      for (let w = baselineWindows; w < feats.length; w++) {
        const f = feats[w];
        if (f.startMs < store.baselineEndMs) continue;
        const v = windowValue(f, def.key, config);
        if (v == null) continue;
        const exp = expectedFor(b, f.metrics.request_rate?.mean ?? null);
        const z = robustZ(v, exp, b.mad, floor);
        const delta = v - exp;
        let hit = false;
        if (def.dir === "up") {
          hit = z >= zThr && delta >= def.minAbs && (def.minRel === undefined || (exp > 0 ? delta / exp >= def.minRel : true)) && (def.minLevel === undefined || v >= def.minLevel);
        } else {
          hit = z <= -zThr && exp > 0 && -delta / exp >= (def.minRel ?? 0.5);
        }
        if (hit) flags.push({ service, key: def.key, category: def.category, dir: def.dir, w, startMs: f.startMs, endMs: f.endMs, value: v, expected: exp, z, crit: def.crit !== undefined && v >= def.crit && def.category !== "traffic_surge" });
      }
    }
  }
  const ml = runMlDetection(store, baselines, config, baselineWindows);
  return { baselines, flags, skipped, baselineWindows, ml, buildMs: performance.now() - t0 };
}

function severityOf(def: MetricDef | undefined, peakValue: number, peakZ: number): AnomalySeverity {
  if (def?.category === "traffic_surge") return "info";
  const az = Math.abs(peakZ);
  let sev: AnomalySeverity = az >= 9 ? "high" : az >= 5 ? "medium" : "low";
  if (def?.warn !== undefined && peakValue < def.warn && SEV_RANK[sev] > SEV_RANK.medium) sev = "medium";
  if (def?.crit !== undefined && peakValue >= def.crit) sev = "critical";
  else if (def?.warn !== undefined && peakValue >= def.warn && SEV_RANK[sev] < SEV_RANK.high) sev = "high";
  return sev;
}

export interface AnomalyOutput {
  anomalies: Anomaly[];
  evidence: Record<string, Evidence>;
  benign: BenignNote[];
}

export function anomaliesAsOf(store: FeatureStore, det: Detection, config: AnalysisConfig, asOf: number, opts?: { skipEvidence?: boolean }): AnomalyOutput {
  const skipEvidence = opts?.skipEvidence ?? false;
  const availW = availableWindows(store, asOf);
  const evidence: Record<string, Evidence> = {};
  const anomalies: Anomaly[] = [];
  const groups = new Map<string, Flag[]>();
  for (const f of det.flags) {
    if (f.w >= availW) continue;
    const k = `${f.service}|${f.key}|${f.dir}`;
    const l = groups.get(k);
    if (l) l.push(f);
    else groups.set(k, [f]);
  }
  const defCache = new Map<string, MetricDef[]>();
  const getDef = (service: string, key: string, dir: string) => {
    if (!defCache.has(service)) defCache.set(service, metricDefs(config, service));
    return defCache.get(service)!.find((d) => d.key === key && d.dir === dir);
  };
  const lastW = availW - 1;

  for (const [, fl] of groups) {
    fl.sort((a, b) => a.w - b.w);
    const episodes: Flag[][] = [];
    for (const f of fl) {
      const cur = episodes[episodes.length - 1];
      if (cur && f.w - cur[cur.length - 1].w <= 2) cur.push(f);
      else episodes.push([f]);
    }
    for (const ep of episodes) {
      const first = ep[0];
      const def = getDef(first.service, first.key, first.dir);
      let confirmIdx = config.persistenceWindows - 1;
      const critIdx = ep.findIndex((f) => f.crit);
      if (critIdx >= 0) confirmIdx = Math.min(confirmIdx, critIdx);
      if (ep.length - 1 < confirmIdx) continue; // not yet persistent: suppress single-window blips
      const confirmedAtMs = ep[confirmIdx].endMs;
      const peak = ep.reduce((a, b) => (Math.abs(b.z) > Math.abs(a.z) ? b : a));
      const last = ep[ep.length - 1];
      const startMin = Math.round((first.startMs - store.start) / 60000);
      const id = `anom-${first.service}-${first.key}${first.dir === "down" ? "-down" : ""}-${startMin}`;
      const severity = severityOf(def, peak.value, peak.z);
      const unit = METRIC_LABEL[first.key] ?? first.key;
      const limitations: string[] = [];
      if (det.baselineWindows < 12) limitations.push(`Baseline built from only ${det.baselineWindows} windows.`);
      if (store.baselineShortened) limitations.push("Baseline period was shortened because the dataset is short.");
      if (def?.derived) limitations.push("Signal derived from log text patterns; reliability depends on message conventions.");
      if (def?.loadNormalized) limitations.push("Compared with load-normalised expectation (regression on request rate fitted on the baseline).");
      const category = first.category;
      // Enrich with Isolation Forest score over the episode windows
      let peakMlScore: number | undefined;
      let peakAttrs: { feature: string; contribution: number }[] | undefined;
      let anySeasonal = false;
      let anyDrift = false;
      for (let w = first.w; w <= last.w; w++) {
        const ms = det.ml.scores.get(`${first.service}|${w}`);
        if (ms) {
          if (peakMlScore === undefined || ms.ifScore > peakMlScore) {
            peakMlScore = ms.ifScore;
            peakAttrs = ms.topAttributions;
          }
          if (ms.seasonalAdjusted) anySeasonal = true;
          if (ms.driftDetected) anyDrift = true;
        }
      }
      const mlConfirmed = peakMlScore !== undefined && peakMlScore >= det.ml.threshold;
      const anom: Anomaly = {
        id, service: first.service, category, metric: first.key, startMs: first.startMs, endMs: last.endMs, confirmedAtMs,
        observed: round(peak.value, 4), expected: round(peak.expected, 4), deviation: round(peak.z, 2), severity,
        method: mlConfirmed
          ? `Hybrid (Robust z-score${def?.loadNormalized ? " + load-normalised OLS" : ""} + Isolation Forest)`
          : `Robust z-score (median/MAD${def?.loadNormalized ? ", load-normalised" : ""}) with ${config.persistenceWindows}-window persistence`,
        evidenceIds: [], ongoing: lastW - last.w <= 1, windows: ep.length,
        explanation: `${unit} ${first.dir === "down" ? "fell" : "rose"} to ${fmtMetric(first.key, peak.value)} (expected ${fmtMetric(first.key, peak.expected)}, robust z=${peak.z.toFixed(1)}${peakMlScore !== undefined ? `, IF=${peakMlScore.toFixed(2)}` : ""}) over ${ep.length} window(s).`,
        limitations,
        mlScore: peakMlScore,
        featureAttributions: peakAttrs,
        seasonalAdjusted: anySeasonal || undefined,
        driftDetected: anyDrift || undefined,
      };
      // evidence
      const feats = store.perService.get(first.service)!;
      const mEvId = `ev-${id}-metric`;
      if (!skipEvidence) {
        const series: { t: number; v: number }[] = [];
        for (let w = Math.max(0, first.w - 10); w < availW; w++) {
          const v = windowValue(feats[w], first.key, config);
          if (v != null) series.push({ t: feats[w].startMs, v: round(v, 4) });
        }
        evidence[mEvId] = {
          id: mEvId, kind: "metric_window", title: `${unit} window series · ${first.service}`, service: first.service, metric: first.key, anomalyId: id,
          summary: anom.explanation, eventIds: [feats[peak.w].metrics[first.key as keyof typeof feats[0]["metrics"]]?.lastEventId].filter(Boolean) as string[], series,
          window: { start: first.startMs, end: last.endMs },
        };
      }
      anom.evidenceIds.push(mEvId);
      const evs = eventsInRange(store, first.service, first.startMs, Math.min(last.endMs, asOf)).filter(
        (e) => e.event_type !== "metric" && (e.severity === "error" || e.severity === "fatal" || e.severity === "warn" || ["restart", "timeout", "retry", "deployment"].includes(e.event_type)),
      );
      if (evs.length) {
        const lId = `ev-${id}-logs`;
        if (!skipEvidence) {
          const sel = [...evs.slice(0, 5), ...evs.slice(-3)].filter((e, i, a) => a.findIndex((x) => x.event_id === e.event_id) === i);
          evidence[lId] = { id: lId, kind: "log_events", title: `Supporting log events · ${first.service}`, service: first.service, anomalyId: id, summary: `${evs.length} warning/error-class events during the anomaly window; ${sel.length} sampled.`, eventIds: sel.map((e) => e.event_id), window: { start: first.startMs, end: last.endMs } };
        }
        anom.evidenceIds.push(lId);
      }
      anomalies.push(anom);
    }
  }

  // Template novelty (frequency-based): error templates never seen during the baseline
  const availEnd = store.start + availW * store.windowMs;
  const novelByService = new Map<string, { tpl: string; first: number; confirmed: number; count: number; last: number; ids: string[] }[]>();
  for (const [tplId, evs] of store.errTemplateEvents) {
    if (evs[0].timestamp < store.baselineEndMs) continue;
    const perWin = new Map<number, number>();
    let cum = 0;
    let maxWin = 0;
    let confirmed: number | null = null;
    const used: typeof evs = [];
    for (const e of evs) {
      if (e.timestamp >= availEnd) break;
      used.push(e);
      cum++;
      const w = Math.floor((e.timestamp - store.start) / store.windowMs);
      const c = (perWin.get(w) ?? 0) + 1;
      perWin.set(w, c);
      maxWin = Math.max(maxWin, c);
      if (confirmed === null && cum >= 3 && maxWin >= 2) confirmed = store.start + (w + 1) * store.windowMs;
    }
    if (confirmed === null) continue;
    const svcCount = new Map<string, number>();
    used.forEach((e) => svcCount.set(e.service_name, (svcCount.get(e.service_name) ?? 0) + 1));
    const svc = [...svcCount.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const l = novelByService.get(svc) ?? [];
    l.push({ tpl: tplId, first: used[0].timestamp, confirmed, count: used.length, last: used[used.length - 1].timestamp, ids: used.slice(0, 2).map((e) => e.event_id) });
    novelByService.set(svc, l);
  }
  for (const [svc, list] of novelByService) {
    const first = Math.min(...list.map((x) => x.first));
    const startMs = Math.floor((first - store.start) / store.windowMs) * store.windowMs + store.start;
    const confirmedAtMs = Math.min(...list.map((x) => x.confirmed));
    const total = list.reduce((a, b) => a + b.count, 0);
    const id = `anom-${svc}-novel_templates-${Math.round((startMs - store.start) / 60000)}`;
    const lastMs = Math.max(...list.map((x) => x.last));
    const ids = list.flatMap((x) => x.ids).slice(0, 8);
    const lId = `ev-${id}-logs`;
    if (!skipEvidence) {
      const tpls = list.map((x) => store.templates.get(x.tpl)?.template ?? x.tpl);
      evidence[lId] = { id: lId, kind: "template", title: `Novel error templates · ${svc}`, service: svc, anomalyId: id, summary: `${list.length} error template(s) absent from the baseline period: ${tpls.slice(0, 3).map((t) => `“${t.slice(0, 90)}”`).join("; ")}`, eventIds: ids, window: { start: startMs, end: lastMs } };
    }
    anomalies.push({
      id, service: svc, category: "novel_error_pattern", metric: "novel_templates", startMs, endMs: Math.max(lastMs, startMs + store.windowMs), confirmedAtMs,
      observed: list.length, expected: 0, deviation: total, severity: total >= 15 ? "high" : "medium",
      method: "Frequency-based template novelty (unseen in baseline, ≥3 occurrences, ≥2 in one window)",
      evidenceIds: [lId], ongoing: lastMs >= availEnd - 2 * store.windowMs, windows: Math.max(1, Math.round((lastMs - first) / store.windowMs)),
      explanation: `${list.length} error template(s) never observed during the baseline appeared ${total} time(s) in ${svc}.`,
      limitations: ["Novelty is measured against the baseline period only; templates are derived by masking numbers and identifiers."],
    });
  }

  // Multivariate Isolation Forest episodes (when IF flags persistent anomaly without univariate flag)
  if (det.ml.forestTrained) {
    for (const svc of store.services) {
      const feats = store.perService.get(svc)!;
      const mlEps: { w: number; startMs: number; endMs: number; ifScore: number; attrs: { feature: string; contribution: number }[]; seasonal: boolean; drift: boolean }[][] = [];
      for (let w = det.baselineWindows; w < availW && w < feats.length; w++) {
        const ms = det.ml.scores.get(`${svc}|${w}`);
        if (!ms || !ms.anomalous) continue;
        // Skip if a univariate non-info anomaly already covers this service & window
        const covered = anomalies.some((a) => a.service === svc && a.severity !== "info" && ms.startMs >= a.startMs && ms.endMs <= a.endMs);
        if (covered) continue;
        const cur = mlEps[mlEps.length - 1];
        if (cur && w - cur[cur.length - 1].w <= 2) cur.push({ w, startMs: ms.startMs, endMs: ms.endMs, ifScore: ms.ifScore, attrs: ms.topAttributions, seasonal: ms.seasonalAdjusted, drift: ms.driftDetected });
        else mlEps.push([{ w, startMs: ms.startMs, endMs: ms.endMs, ifScore: ms.ifScore, attrs: ms.topAttributions, seasonal: ms.seasonalAdjusted, drift: ms.driftDetected }]);
      }
      for (const ep of mlEps) {
        if (ep.length < config.persistenceWindows) continue;
        const first = ep[0];
        const last = ep[ep.length - 1];
        const peak = ep.reduce((a, b) => (b.ifScore > a.ifScore ? b : a));
        const topFeat = peak.attrs[0]?.feature ?? "multivariate";
        const cat: AnomalyCategory =
          topFeat === "error_z" || topFeat === "novel_err_ratio" ? "error_burst"
            : topFeat === "latency_z" ? "latency_degradation"
              : topFeat === "memory_z" || topFeat === "gc_z" ? "memory_growth"
                : topFeat === "queue_z" ? "queue_accumulation"
                  : topFeat === "timeout_retry_z" ? "dependency_failure"
                    : "resource_saturation";
        const startMin = Math.round((first.startMs - store.start) / 60000);
        const id = `anom-${svc}-multivariate_if-${startMin}`;
        const confirmedAtMs = ep[config.persistenceWindows - 1].endMs;
        const sev: AnomalySeverity = peak.ifScore >= det.ml.threshold + 0.12 ? "high" : peak.ifScore >= det.ml.threshold + 0.05 ? "medium" : "low";
        const mEvId = `ev-${id}-metric`;
        if (!skipEvidence) {
          evidence[mEvId] = {
            id: mEvId, kind: "metric_window", title: `Isolation Forest multivariate score · ${svc}`, service: svc, metric: "multivariate_if", anomalyId: id,
            summary: `Multivariate Isolation Forest score ${peak.ifScore.toFixed(3)} (threshold ${det.ml.threshold}). Top drivers: ${peak.attrs.map((a) => `${a.feature}=${a.contribution}`).join(", ") || "combined dimensions"}.`,
            eventIds: [], series: ep.map((x) => ({ t: x.startMs, v: x.ifScore })), window: { start: first.startMs, end: last.endMs },
          };
        }
        anomalies.push({
          id, service: svc, category: cat, metric: "multivariate_if", startMs: first.startMs, endMs: last.endMs, confirmedAtMs,
          observed: peak.ifScore, expected: det.ml.threshold, deviation: round((peak.ifScore - det.ml.threshold) / 0.05, 2), severity: sev,
          method: `Isolation Forest (${det.ml.baselineSamples} baseline vectors, threshold ${det.ml.threshold})`,
          evidenceIds: [mEvId], ongoing: lastW - last.w <= 1, windows: ep.length,
          explanation: `Multivariate Isolation Forest detected abnormal joint telemetry on ${svc} (IF=${peak.ifScore.toFixed(3)} vs threshold ${det.ml.threshold}; drivers: ${peak.attrs.map((a) => a.feature).join(", ") || "joint shift"}) over ${ep.length} window(s).`,
          limitations: ["Isolation Forest trained on leading baseline period only; assumes baseline represents normal multi-metric covariance."],
          mlScore: peak.ifScore, featureAttributions: peak.attrs, seasonalAdjusted: peak.seasonal || undefined, driftDetected: peak.drift || undefined,
        });
      }
    }
  }

  // Benign traffic surges: surge without concurrent adverse anomalies
  const adverse = anomalies.filter((a) => ["error_burst", "latency_degradation", "dependency_failure", "novel_error_pattern", "service_instability", "memory_growth", "queue_accumulation"].includes(a.category));
  const surges = anomalies.filter((a) => a.category === "traffic_surge");
  const benignIds: string[] = [];
  for (const s of surges) {
    const concurrent = adverse.some((a) => a.service === s.service && a.startMs <= s.endMs && a.endMs >= s.startMs);
    if (!concurrent) {
      s.benign = true;
      benignIds.push(s.id);
    }
  }
  const benign: BenignNote[] = [];
  const bs = surges.filter((s) => s.benign).sort((a, b) => a.startMs - b.startMs);
  const clusters: Anomaly[][] = [];
  for (const s of bs) {
    const c = clusters[clusters.length - 1];
    if (c && s.startMs <= Math.max(...c.map((x) => x.endMs)) + store.windowMs) c.push(s);
    else clusters.push([s]);
  }
  for (const c of clusters) {
    const lead = c.reduce((a, b) => (b.deviation > a.deviation ? b : a));
    const feats = store.perService.get(lead.service)!;
    const inWin = feats.filter((f) => f.startMs >= lead.startMs && f.endMs <= lead.endMs + 1);
    const errs = inWin.map((f) => f.metrics.error_rate?.mean).filter((x): x is number => x != null);
    const rts = inWin.map((f) => f.metrics.response_time?.mean).filter((x): x is number => x != null);
    const be = det.baselines.get(`${lead.service}|error_rate`);
    const br = det.baselines.get(`${lead.service}|response_time`);
    const parts = [`Request rate on ${lead.service} reached ${fmtMetric("request_rate", lead.observed)} (baseline ${fmtMetric("request_rate", lead.expected)}).`];
    if (errs.length && be) parts.push(`Error rate during the surge averaged ${fmtMetric("error_rate", errs.reduce((a, b) => a + b, 0) / errs.length)} (baseline ${fmtMetric("error_rate", be.med)}).`);
    if (rts.length && br) parts.push(`Response time averaged ${fmtMetric("response_time", rts.reduce((a, b) => a + b, 0) / rts.length)} (baseline ${fmtMetric("response_time", br.med)}).`);
    parts.push(`No concurrent error, latency or saturation anomalies were detected on ${c.length} affected service(s), so this is classified as benign load growth, not an incident.`);
    benign.push({ service: c.map((x) => x.service).join(", "), startMs: Math.min(...c.map((x) => x.startMs)), endMs: Math.max(...c.map((x) => x.endMs)), title: "Benign traffic surge", explanation: parts.join(" "), anomalyIds: c.map((x) => x.id) });
  }
  void benignIds;
  anomalies.sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
  return { anomalies, evidence, benign };
}

/**
 * Single-pass O(W) causal anomaly snapshot builder for ML feature extraction.
 * Produces for every window w in [fromW, toW) the exact set of non-info anomalies
 * confirmed by w.endMs whose interval reaches w.startMs (zero future leakage).
 */
export function causalAnomaliesByWindow(
  store: FeatureStore,
  det: Detection,
  config: AnalysisConfig,
  fromW: number,
  toW: number,
): Map<number, Anomaly[]> {
  const byWin = new Map<number, Anomaly[]>();
  const pushWin = (w: number, anom: Anomaly) => {
    if (w < fromW || w >= toW) return;
    let list = byWin.get(w);
    if (!list) {
      list = [];
      byWin.set(w, list);
    }
    list.push(anom);
  };

  const covered = new Set<string>();
  const defCache = new Map<string, MetricDef[]>();
  const getDef = (service: string, key: string, dir: string) => {
    let defs = defCache.get(service);
    if (!defs) {
      defs = metricDefs(config, service);
      defCache.set(service, defs);
    }
    return defs.find((d) => d.key === key && d.dir === dir);
  };

  // 1. Univariate metric/log-ratio episodes grouped once in O(|flags| log |flags|)
  const groups = new Map<string, Flag[]>();
  for (const f of det.flags) {
    if (f.w >= toW || f.category === "traffic_surge") continue;
    const k = `${f.service}|${f.key}|${f.dir}`;
    const l = groups.get(k);
    if (l) l.push(f);
    else groups.set(k, [f]);
  }

  for (const [, fl] of groups) {
    fl.sort((a, b) => a.w - b.w);
    const episodes: Flag[][] = [];
    for (const f of fl) {
      const cur = episodes[episodes.length - 1];
      if (cur && f.w - cur[cur.length - 1].w <= 2) cur.push(f);
      else episodes.push([f]);
    }
    for (const ep of episodes) {
      const first = ep[0];
      const def = getDef(first.service, first.key, first.dir);
      const startMin = Math.round((first.startMs - store.start) / 60000);
      const id = `anom-${first.service}-${first.key}${first.dir === "down" ? "-down" : ""}-${startMin}`;
      let firstCrit = -1;
      let peak = ep[0];
      for (let i = 0; i < ep.length; i++) {
        const cur = ep[i];
        if (cur.crit && firstCrit < 0) firstCrit = i;
        if (Math.abs(cur.z) > Math.abs(peak.z)) peak = cur;
        const confirmIdx = firstCrit >= 0 ? Math.min(config.persistenceWindows - 1, firstCrit) : config.persistenceWindows - 1;
        if (i < confirmIdx) continue;
        const confirmedAtMs = ep[confirmIdx].endMs;
        const anom: Anomaly = {
          id,
          service: first.service,
          category: first.category,
          metric: first.key,
          startMs: first.startMs,
          endMs: cur.endMs,
          confirmedAtMs,
          observed: round(peak.value, 4),
          expected: round(peak.expected, 4),
          deviation: round(peak.z, 2),
          severity: severityOf(def, peak.value, peak.z),
          method: "",
          evidenceIds: [],
          ongoing: true,
          windows: i + 1,
          explanation: "",
          limitations: [],
        };
        pushWin(cur.w, anom);
        covered.add(`${first.service}|${cur.w}`);
        if (i === ep.length - 1 || ep[i + 1].w > cur.w + 1) {
          pushWin(cur.w + 1, anom);
        }
      }
    }
  }

  // 2. Novel error templates confirmed progressively across windows
  const novelPerSvcWin = new Map<string, { startW: number; confirmedAtMs: number; count: number; total: number }>();
  for (const [, evs] of store.errTemplateEvents) {
    if (!evs.length || evs[0].timestamp < store.baselineEndMs) continue;
    const perWin = new Map<number, number>();
    let cum = 0;
    let maxWin = 0;
    let confirmedW = -1;
    let confirmedAtMs = 0;
    const winList: number[] = [];
    const svcCountByWin: { w: number; svcCounts: Map<string, number>; cumTotal: number }[] = [];
    const runningSvc = new Map<string, number>();

    let idx = 0;
    while (idx < evs.length) {
      const w = Math.floor((evs[idx].timestamp - store.start) / store.windowMs);
      if (w >= toW) break;
      let winC = 0;
      while (idx < evs.length) {
        const ew = Math.floor((evs[idx].timestamp - store.start) / store.windowMs);
        if (ew !== w) break;
        cum++;
        winC++;
        runningSvc.set(evs[idx].service_name, (runningSvc.get(evs[idx].service_name) ?? 0) + 1);
        idx++;
      }
      perWin.set(w, winC);
      maxWin = Math.max(maxWin, winC);
      if (confirmedW < 0 && cum >= 3 && maxWin >= 2) {
        confirmedW = w;
        confirmedAtMs = store.start + (w + 1) * store.windowMs;
      }
      winList.push(w);
      svcCountByWin.push({ w, svcCounts: new Map(runningSvc), cumTotal: cum });
    }
    if (confirmedW < 0) continue;
    const firstW = winList[0];
    for (let j = 0; j < svcCountByWin.length; j++) {
      const snap = svcCountByWin[j];
      if (snap.w < confirmedW) continue;
      let topSvc = "";
      let topN = -1;
      for (const [svc, n] of snap.svcCounts) {
        if (n > topN) {
          topN = n;
          topSvc = svc;
        }
      }
      if (!topSvc) continue;
      const addSnap = (targetW: number) => {
        if (targetW < fromW || targetW >= toW) return;
        const key = `${topSvc}|${targetW}`;
        const prev = novelPerSvcWin.get(key);
        if (prev) {
          prev.count += 1;
          prev.total += snap.cumTotal;
          prev.confirmedAtMs = Math.min(prev.confirmedAtMs, confirmedAtMs);
          prev.startW = Math.min(prev.startW, firstW);
        } else {
          novelPerSvcWin.set(key, { startW: firstW, confirmedAtMs, count: 1, total: snap.cumTotal });
        }
      };
      addSnap(snap.w);
      if (snap.w === firstW && (j + 1 >= svcCountByWin.length || svcCountByWin[j + 1].w > snap.w + 1)) {
        addSnap(snap.w + 1);
      }
    }
  }
  for (const [key, info] of novelPerSvcWin) {
    const sep = key.indexOf("|");
    const svc = key.slice(0, sep);
    const w = Number(key.slice(sep + 1));
    const startMs = store.start + info.startW * store.windowMs;
    const endMs = store.start + (w + 1) * store.windowMs;
    pushWin(w, {
      id: `anom-${svc}-novel_templates-${Math.round((startMs - store.start) / 60000)}`,
      service: svc,
      category: "novel_error_pattern",
      metric: "novel_templates",
      startMs,
      endMs,
      confirmedAtMs: info.confirmedAtMs,
      observed: info.count,
      expected: 0,
      deviation: info.total,
      severity: info.total >= 15 ? "high" : "medium",
      method: "",
      evidenceIds: [],
      ongoing: true,
      windows: Math.max(1, w - info.startW + 1),
      explanation: "",
      limitations: [],
    });
  }

  // 3. Multivariate Isolation Forest episodes (when uncovered)
  if (det.ml.forestTrained) {
    for (const svc of store.services) {
      const feats = store.perService.get(svc);
      if (!feats) continue;
      let ep: { w: number; startMs: number; endMs: number; ifScore: number }[] = [];
      let peak: { w: number; startMs: number; endMs: number; ifScore: number } | null = null;
      const maxW = Math.min(toW, feats.length);
      for (let w = det.baselineWindows; w < maxW; w++) {
        const ms = det.ml.scores.get(`${svc}|${w}`);
        if (!ms || !ms.anomalous || covered.has(`${svc}|${w}`)) continue;
        const item = { w, startMs: ms.startMs, endMs: ms.endMs, ifScore: ms.ifScore };
        if (ep.length && w - ep[ep.length - 1].w <= 2) {
          ep.push(item);
          if (!peak || item.ifScore > peak.ifScore) peak = item;
        } else {
          if (ep.length >= config.persistenceWindows && peak) {
            const last = ep[ep.length - 1];
            const prevAnom: Anomaly = {
              id: `anom-${svc}-multivariate_if-${Math.round((ep[0].startMs - store.start) / 60000)}`,
              service: svc,
              category: "resource_saturation",
              metric: "multivariate_if",
              startMs: ep[0].startMs,
              endMs: last.endMs,
              confirmedAtMs: ep[config.persistenceWindows - 1].endMs,
              observed: peak.ifScore,
              expected: det.ml.threshold,
              deviation: round((peak.ifScore - det.ml.threshold) / 0.05, 2),
              severity: peak.ifScore >= det.ml.threshold + 0.12 ? "high" : peak.ifScore >= det.ml.threshold + 0.05 ? "medium" : "low",
              method: "",
              evidenceIds: [],
              ongoing: true,
              windows: ep.length,
              explanation: "",
              limitations: [],
            };
            pushWin(last.w + 1, prevAnom);
          }
          ep = [item];
          peak = item;
        }
        if (ep.length >= config.persistenceWindows && peak) {
          const anom: Anomaly = {
            id: `anom-${svc}-multivariate_if-${Math.round((ep[0].startMs - store.start) / 60000)}`,
            service: svc,
            category: "resource_saturation",
            metric: "multivariate_if",
            startMs: ep[0].startMs,
            endMs: item.endMs,
            confirmedAtMs: ep[config.persistenceWindows - 1].endMs,
            observed: peak.ifScore,
            expected: det.ml.threshold,
            deviation: round((peak.ifScore - det.ml.threshold) / 0.05, 2),
            severity: peak.ifScore >= det.ml.threshold + 0.12 ? "high" : peak.ifScore >= det.ml.threshold + 0.05 ? "medium" : "low",
            method: "",
            evidenceIds: [],
            ongoing: true,
            windows: ep.length,
            explanation: "",
            limitations: [],
          };
          pushWin(w, anom);
        }
      }
      if (ep.length >= config.persistenceWindows && peak) {
        const last = ep[ep.length - 1];
        pushWin(last.w + 1, {
          id: `anom-${svc}-multivariate_if-${Math.round((ep[0].startMs - store.start) / 60000)}`,
          service: svc,
          category: "resource_saturation",
          metric: "multivariate_if",
          startMs: ep[0].startMs,
          endMs: last.endMs,
          confirmedAtMs: ep[config.persistenceWindows - 1].endMs,
          observed: peak.ifScore,
          expected: det.ml.threshold,
          deviation: round((peak.ifScore - det.ml.threshold) / 0.05, 2),
          severity: peak.ifScore >= det.ml.threshold + 0.12 ? "high" : peak.ifScore >= det.ml.threshold + 0.05 ? "medium" : "low",
          method: "",
          evidenceIds: [],
          ongoing: true,
          windows: ep.length,
          explanation: "",
          limitations: [],
        });
      }
    }
  }

  return byWin;
}
