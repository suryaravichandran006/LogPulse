/**
 * Real-world public LogHub dataset integration: HDFS, BGL, OpenStack.
 *
 * Supports:
 * 1. Authentic LogHub datasets bundled/fetched in `data/loghub/` (HDFS_2k + HDFS_2k_anomaly_label.csv,
 *    BGL_2005-06-08.log contiguous trace, OpenStack_abnormal.log + OpenStack_anomaly_labels.txt).
 * 2. Strict chronological 50% train / 20% validation (Platt calibration) / 30% held-out test split
 *    with zero future-episode leakage and zero training-set calibration fallback.
 * 3. Honest suppression of calibrated failure probabilities when train or val partitions lack
 *    sufficient positive/negative examples (never fabricated).
 * 4. Head-to-head comparison: Hybrid (ML + Stat) vs Isolation Forest (ML) vs Statistical vs Static Thresholds.
 *
 * Labels stay outside ingestion. The supervised block detector fits only on training blocks.
 */
import { blockDetector } from "./block-detector";
import fs from "node:fs";
import path from "node:path";
import type { AnalysisConfig } from "./types";
import { ingestText, parseTimestamp } from "./ingest";
import { buildContext, coreAt } from "./orchestrator";
import {
  buildSamplesFromStore, computeCalibrationMetrics, extractCausalPredictionFeatures,
  predictFailureProbability, trainCalibratedFailureModelSplit, type FeatureExtractCache, type LabeledWindowSample,
} from "./ml-predict";
import { buildAdjacency } from "./topology";
import { hashString, mulberry32, round } from "./util";

export type LogHubDatasetId = "loghub-hdfs" | "loghub-bgl" | "loghub-openstack";

export interface LogHubMeta {
  id: LogHubDatasetId;
  name: string;
  format: "hdfs" | "bgl" | "openstack";
  description: string;
  limitations: string[];
  hasRootCauseTruth: boolean;
}

export const LOGHUB_DATASETS: LogHubMeta[] = [
  {
    id: "loghub-hdfs",
    name: "LogHub · HDFS (Hadoop DFS Block Traces)",
    format: "hdfs",
    description: "Authentic LogHub HDFS_2k traces with real block-level anomaly labels from HDFS anomaly_label.csv.",
    limitations: [
      "HDFS logs contain discrete block lifecycle events without continuous CPU/memory telemetry.",
      "HDFS_2k is a 2,000-line sample spanning ~38 hours where most anomalous blocks appear as incomplete INFO-level block sequences rather than explicit ERROR lines.",
      "HDFS ground truth labels anomalous block IDs rather than root-cause service hops, so root-cause accuracy is not applicable.",
    ],
    hasRootCauseTruth: false,
  },
  {
    id: "loghub-bgl",
    name: "LogHub · BGL (BlueGene/L Supercomputer RAS)",
    format: "bgl",
    description: "Authentic LLNL BlueGene/L RAS hardware/kernel logs (contiguous 2005-06-08 day, 10,676 lines) with real alert category labels.",
    limitations: [
      "BGL ground truth labels alert lines directly in column 1 (stripped before ingestion so detectors cannot see labels).",
      "Supercomputer RAS logs lack HTTP request rates and distributed trace spans.",
      "Alert bursts can occur abruptly with short pre-failure lead times.",
    ],
    hasRootCauseTruth: true,
  },
  {
    id: "loghub-openstack",
    name: "LogHub · OpenStack (CloudLab Nova Compute)",
    format: "openstack",
    description: "Authentic CloudLab OpenStack_abnormal.log (18,434 lines) with 4 real injected VM anomaly instances from anomaly_labels.txt.",
    limitations: [
      "OpenStack logs provide API request latency and nova-compute VM spawn durations, but no host CPU/memory time series.",
      "All 4 injected VM anomalies occur in the second half of the trace after an ~88-minute normal baseline, so single-dataset chronological training (0..50%) has 0 positive failures and calibrated failure probabilities are suppressed.",
    ],
    hasRootCauseTruth: true,
  },
];

export interface LogHubBenchmarkPackage {
  meta: LogHubMeta;
  rawLogText: string;
  blockLabels?: Set<string>;
  synthetic: boolean;
  dataSource: "authentic_loghub" | "synthetic_fallback";
  sourceDetail: string;
  evalWindowMinutes: number;
  evalBaselineMinutes: number;
  evalMinSamples: number;
  /** Ground truth intervals — strictly isolated from detection/forecasting inputs */
  positiveRanges: { startMs: number; endMs: number; rootCauseService: string | null }[];
  totalLines: number;
}

/** Extract BGL ground-truth alert timestamps from column 1 (`-` = normal, anything else = alert).
 * Uses column 5 (YYYY-MM-DD-HH.MM.SS.micros) to match ingestText's timestamp parser exactly. */
export function extractBglGroundTruth(rawText: string): { startMs: number; endMs: number; rootCauseService: string | null }[] {
  const ranges: { startMs: number; endMs: number; rootCauseService: string | null }[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = /^(\S+)\s+(\d{9,12})\s+\d{4}\.\d{2}\.\d{2}\s+\S+\s+(\d{4}-\d{2}-\d{2}-\d{2}\.\d{2}\.\d{2}(?:\.\d+)?)\s+\S+\s+\S+\s+(\S+)/.exec(line);
    if (m && m[1] !== "-") {
      const parsed = parseTimestamp(m[3]);
      const ts = parsed ? parsed.ms : Number(m[2]) * 1000;
      ranges.push({ startMs: ts, endMs: ts + 60_000, rootCauseService: m[4].toLowerCase() });
    }
  }
  return ranges;
}

/** Parse HDFS anomaly_label.csv (`BlockId,Label`) into a set of anomalous block IDs. */
export function parseHdfsLabelCsv(csvText: string): Set<string> {
  const bad = new Set<string>();
  for (const line of csvText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^BlockId/i.test(trimmed)) continue;
    const [blk, label] = trimmed.split(",").map((s) => s.trim());
    if (blk && /anomaly|1|true|abnormal/i.test(label ?? "")) bad.add(blk);
  }
  return bad;
}

/** Extract HDFS ground-truth ranges by matching `blk_*` tokens in raw HDFS logs against anomaly_label.csv. */
export function extractHdfsGroundTruth(rawText: string, badBlocks: Set<string>): { startMs: number; endMs: number; rootCauseService: string | null }[] {
  const ranges: { startMs: number; endMs: number; rootCauseService: string | null }[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    const mTs = /^(\d{6}\s+\d{6})\s+/.exec(line);
    if (!mTs) continue;
    const mBlk = /\b(blk_-?\d+)\b/.exec(line);
    if (!mBlk || !badBlocks.has(mBlk[1])) continue;
    const parsed = parseTimestamp(mTs[1]);
    if (parsed) {
      ranges.push({ startMs: parsed.ms, endMs: parsed.ms + 60_000, rootCauseService: null });
    }
  }
  return ranges;
}

/** Parse OpenStack `anomaly_labels.txt` UUIDs and extract timestamp ranges from raw OpenStack logs. */
export function parseOpenStackAnomalyIds(txt: string): Set<string> {
  const ids = new Set<string>();
  for (const m of txt.matchAll(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi)) {
    ids.add(m[1].toLowerCase());
  }
  return ids;
}

export function extractOpenStackGroundTruth(rawText: string, anomalyIds: Set<string>): { startMs: number; endMs: number; rootCauseService: string | null }[] {
  const perInstance = new Map<string, { minTs: number; maxTs: number }>();
  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const instMatch = /\[instance:\s*([0-9a-f-]{8,})\]/i.exec(line);
    if (!instMatch) continue;
    const id = instMatch[1].toLowerCase();
    if (!anomalyIds.has(id)) continue;
    const tsMatch = /^\S+\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?)/.exec(line);
    const parsed = tsMatch ? parseTimestamp(tsMatch[1]) : null;
    if (!parsed) continue;
    const cur = perInstance.get(id);
    if (!cur) perInstance.set(id, { minTs: parsed.ms, maxTs: parsed.ms });
    else {
      cur.minTs = Math.min(cur.minTs, parsed.ms);
      cur.maxTs = Math.max(cur.maxTs, parsed.ms);
    }
  }
  return [...perInstance.values()].map((r) => ({
    startMs: r.minTs,
    endMs: Math.max(r.maxTs, r.minTs + 60_000),
    rootCauseService: "nova-compute",
  }));
}

function loghubDataDir(): string {
  return path.resolve(process.env.LOGPULSE_LOGHUB_DIR ?? path.join(process.cwd(), "data", "loghub"));
}

function buildSyntheticLogHubFallback(id: LogHubDatasetId, meta: LogHubMeta): LogHubBenchmarkPackage {
  const rng = mulberry32(hashString(`loghub:${id}:v1`));
  const ri = (lo: number, hi: number) => Math.floor(lo + rng() * (hi - lo + 1));
  const lines: string[] = [];
  const positiveRanges: { startMs: number; endMs: number; rootCauseService: string | null }[] = [];

  if (id === "loghub-hdfs") {
    const baseMs = Date.UTC(2008, 10, 9, 20, 0, 0);
    const fmtHdfs = (ms: number) => {
      const d = new Date(ms);
      const p2 = (n: number) => String(n).padStart(2, "0");
      return `${p2(d.getUTCFullYear() % 100)}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())} ${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}`;
    };
    const faultWindows = [{ startMin: 140, endMin: 175 }, { startMin: 260, endMin: 310 }];
    for (const fw of faultWindows) positiveRanges.push({ startMs: baseMs + fw.startMin * 60000, endMs: baseMs + fw.endMin * 60000, rootCauseService: null });
    let blkSeq = 1608999687;
    for (let min = 0; min < 360; min++) {
      const tMs = baseMs + min * 60000;
      const inFault = faultWindows.some((fw) => min >= fw.startMin && min < fw.endMin);
      for (let b = 0; b < 4; b++) {
        blkSeq += 17;
        const blk = `blk_-${blkSeq}919862900`;
        const pid = 100 + ri(1, 500);
        const ip1 = `10.250.${ri(10, 25)}.${ri(10, 200)}:50010`;
        const ip2 = `10.251.${ri(10, 25)}.${ri(10, 200)}:50010`;
        lines.push(`${fmtHdfs(tMs + ri(0, 5000))} ${pid} INFO dfs.DataNode$DataXceiver: Receiving block ${blk} src: /${ip1} dest: /${ip2}`);
        if (inFault && rng() < 0.65) {
          lines.push(`${fmtHdfs(tMs + ri(13000, 25000))} ${pid} WARN dfs.DataNode$DataXceiver: ${ip1}:DataXceiver: java.io.IOException: Connection reset by peer for ${blk}`);
          lines.push(`${fmtHdfs(tMs + ri(26000, 40000))} ${pid + 2} ERROR dfs.DataNode$PacketResponder: PacketResponder 2 for block ${blk} terminating prematurely due to write timeout`);
        } else {
          lines.push(`${fmtHdfs(tMs + ri(15000, 45000))} ${pid} INFO dfs.DataNode$PacketResponder: PacketResponder 1 for block ${blk} terminating`);
        }
      }
    }
  } else if (id === "loghub-bgl") {
    const baseMs = Date.UTC(2005, 5, 3, 15, 0, 0);
    const fmtBglDate = (ms: number) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, ".");
    const fmtBglTs = (ms: number) => {
      const d = new Date(ms);
      const p2 = (n: number) => String(n).padStart(2, "0");
      return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}-${p2(d.getUTCHours())}.${p2(d.getUTCMinutes())}.${p2(d.getUTCSeconds())}.${String(d.getUTCMilliseconds() * 1000).padStart(6, "0")}`;
    };
    const faultWindows = [{ startMin: 145, endMin: 175, root: "kernel" }, { startMin: 265, endMin: 315, root: "kernel" }];
    for (const fw of faultWindows) positiveRanges.push({ startMs: baseMs + fw.startMin * 60000, endMs: baseMs + fw.endMin * 60000, rootCauseService: fw.root });
    for (let min = 0; min < 360; min++) {
      const tMs = baseMs + min * 60000;
      const inFault = faultWindows.some((fw) => min >= fw.startMin && min < fw.endMin);
      for (let i = 0; i < 4; i++) {
        const ts = tMs + i * 12000;
        const epoch = Math.floor(ts / 1000);
        if (inFault && i < 2) {
          lines.push(`KERNSTOR ${epoch} ${fmtBglDate(ts)} R02-M1-N0 ${fmtBglTs(ts)} R02-M1-N0 RAS KERNEL FATAL Lustre mount FAILED : I/O timeout`);
        } else {
          lines.push(`- ${epoch} ${fmtBglDate(ts)} R02-M1-N0 ${fmtBglTs(ts)} R02-M1-N0 RAS KERNEL INFO instruction cache parity error corrected`);
        }
      }
    }
  } else {
    const baseMs = Date.UTC(2017, 4, 16, 0, 0, 0);
    const fmtOs = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 23);
    const faultWindows = [{ startMin: 140, endMin: 175, root: "nova-compute" }, { startMin: 260, endMin: 315, root: "nova-compute" }];
    for (const fw of faultWindows) positiveRanges.push({ startMs: baseMs + fw.startMin * 60000, endMs: baseMs + fw.endMin * 60000, rootCauseService: fw.root });
    for (let min = 0; min < 360; min++) {
      const tMs = baseMs + min * 60000;
      const inFault = faultWindows.some((fw) => min >= fw.startMin && min < fw.endMin);
      for (let i = 0; i < 4; i++) {
        const ts = tMs + i * 12000;
        if (inFault && i < 2) {
          lines.push(`nova-compute.log.1 ${fmtOs(ts)} 2931 ERROR nova.compute.manager [req-00000000-0000-0000-0000-000000000001 - - -] [instance: inst-1] Took 42.10 seconds to build instance.`);
        } else {
          lines.push(`nova-compute.log.1 ${fmtOs(ts)} 2931 INFO nova.compute.manager [req-00000000-0000-0000-0000-000000000001 - - -] [instance: inst-1] Took 18.20 seconds to build instance.`);
        }
      }
    }
  }

  return {
    meta: {
      ...meta,
      name: `${meta.name} (Synthetic Fallback)`,
      limitations: [
        "Authentic LogHub data files were not found in data/loghub/; using LogHub-schema synthetic fallback trace.",
        ...meta.limitations,
      ],
    },
    rawLogText: lines.join("\n"),
    synthetic: true,
    dataSource: "synthetic_fallback",
    sourceDetail: "synthetic schema-matched fallback (data/loghub files not found)",
    evalWindowMinutes: 5,
    evalBaselineMinutes: 90,
    evalMinSamples: 5,
    positiveRanges,
    totalLines: lines.length,
  };
}

const g = globalThis as typeof globalThis & { __lpLoghubPkg?: Map<string, LogHubBenchmarkPackage> };
const pkgCache = (g.__lpLoghubPkg ??= new Map());

/**
 * Loads authentic LogHub datasets from `data/loghub/` when present,
 * falling back to clearly-labeled synthetic traces only if files are absent.
 */
export function buildLogHubBenchmark(id: LogHubDatasetId): LogHubBenchmarkPackage {
  const dir = loghubDataDir();
  const cacheKey = `${dir}|${id}`;
  const hit = pkgCache.get(cacheKey);
  if (hit) return hit;

  const meta = LOGHUB_DATASETS.find((d) => d.id === id)!;
  let pkg: LogHubBenchmarkPackage | null = null;

  if (id === "loghub-hdfs") {
    const logPath = path.join(dir, "HDFS_2k.log");
    const lblPath = path.join(dir, "HDFS_2k_anomaly_label.csv");
    if (fs.existsSync(logPath) && fs.existsSync(lblPath)) {
      const rawLogText = fs.readFileSync(logPath, "utf8");
      const badBlocks = parseHdfsLabelCsv(fs.readFileSync(lblPath, "utf8"));
      const positiveRanges = extractHdfsGroundTruth(rawLogText, badBlocks);
      pkg = {
        meta,
        blockLabels: badBlocks,
        rawLogText,
        synthetic: false,
        dataSource: "authentic_loghub",
        sourceDetail: "logpai/loghub HDFS_2k.log + logpai/loglizer anomaly_label.csv",
        evalWindowMinutes: 30,
        evalBaselineMinutes: 360, // 12 windows (6h out of ~38h)
        evalMinSamples: 4,
        positiveRanges,
        totalLines: rawLogText.split(/\r?\n/).filter(Boolean).length,
      };
    }
  } else if (id === "loghub-bgl") {
    const logPath = path.join(dir, "BGL_2005-06-08.log");
    if (fs.existsSync(logPath)) {
      const rawLogText = fs.readFileSync(logPath, "utf8");
      const positiveRanges = extractBglGroundTruth(rawLogText);
      pkg = {
        meta,
        rawLogText,
        synthetic: false,
        dataSource: "authentic_loghub",
        sourceDetail: "Zenodo 8196385 BGL.zip (contiguous UTC day 2005.06.08, 10,676 lines)",
        evalWindowMinutes: 15,
        evalBaselineMinutes: 240, // 16 windows (4h out of ~17h span)
        evalMinSamples: 3,
        positiveRanges,
        totalLines: rawLogText.split(/\r?\n/).filter(Boolean).length,
      };
    }
  } else if (id === "loghub-openstack") {
    const logPath = path.join(dir, "OpenStack_abnormal.log");
    const lblPath = path.join(dir, "OpenStack_anomaly_labels.txt");
    if (fs.existsSync(logPath) && fs.existsSync(lblPath)) {
      const rawLogText = fs.readFileSync(logPath, "utf8");
      const anomalyIds = parseOpenStackAnomalyIds(fs.readFileSync(lblPath, "utf8"));
      const positiveRanges = extractOpenStackGroundTruth(rawLogText, anomalyIds);
      pkg = {
        meta,
        rawLogText,
        synthetic: false,
        dataSource: "authentic_loghub",
        sourceDetail: "Zenodo 8196385 OpenStack.tar.gz (openstack_abnormal.log + anomaly_labels.txt)",
        evalWindowMinutes: 5,
        evalBaselineMinutes: 50, // 10 windows (50m normal baseline out of 137m trace)
        evalMinSamples: 3,
        positiveRanges,
        totalLines: rawLogText.split(/\r?\n/).filter(Boolean).length,
      };
    }
  }

  if (!pkg) {
    pkg = buildSyntheticLogHubFallback(id, meta);
  }
  pkgCache.set(cacheKey, pkg);
  return pkg;
}

export interface DetectorComparisonMetrics {
  detector: "hybrid_ml_stat" | "isolation_forest_only" | "statistical_only" | "static_threshold";
  label: string;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  fpr: number | null;
  meanLeadMin: number | null;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
}

export interface LogHubDatasetEval {
  id: LogHubDatasetId;
  name: string;
  format: string;
  synthetic: boolean;
  dataSource: "authentic_loghub" | "synthetic_fallback";
  sourceDetail: string;
  totalLines: number;
  parsedRecords: number;
  split: {
    trainWindows: number;
    valWindows: number;
    testWindows: number;
    trainEndMs: number;
    valEndMs: number;
    testEndMs: number;
  };
  detectors: DetectorComparisonMetrics[];
  blockDetection?: ReturnType<typeof blockDetector>["metrics"];
  rootCauseAccuracy: number | null;
  probabilityCalibration: {
    calibrated: boolean;
    suppressionReason?: string;
    brierScore: number | null;
    ece: number | null;
    prAuc: number | null;
  };
  limitations: string[];
}

const div = (a: number, b: number) => (b === 0 ? null : round(a / b, 4));
const calcF1 = (p: number | null, r: number | null) => (p != null && r != null && p + r > 0 ? round((2 * p * r) / (p + r), 4) : null);

/**
 * Reproducible chronological train/validation/test evaluation on a LogHub dataset.
 * - Train windows (0..50%): fits baselines + Isolation Forest + Logistic Regression weights
 * - Val windows (50..70%): fits Platt calibration strictly out-of-sample (never touches train or test)
 * - Test windows (70..100%): strictly held-out evaluation
 */
export function evaluateLogHubDataset(id: LogHubDatasetId, config: AnalysisConfig): LogHubDatasetEval {
  const pkg = buildLogHubBenchmark(id);
  const ingested = ingestText(pkg.rawLogText, {
    datasetId: id,
    filename: `${id}.log`,
    redaction: config.redaction,
    defaultYear: id === "loghub-hdfs" ? 2008 : id === "loghub-bgl" ? 2005 : 2017,
    synthetic: pkg.synthetic,
  });

  const evalCfg: AnalysisConfig = {
    ...config,
    windowMinutes: pkg.evalWindowMinutes,
    baselineMinutes: pkg.evalBaselineMinutes,
    minSamplesPerWindow: pkg.evalMinSamples,
    persistenceWindows: 1, // LogHub discrete bursts/single-VM spawns can occur inside a single window
    dependencies: [
      ...config.dependencies,
      { from: "nova-api", to: "nova-scheduler" },
      { from: "nova-scheduler", to: "nova-compute" },
      { from: "app", to: "kernel" },
      { from: "hdfs-namenode", to: "hdfs-datanode" },
    ],
  };

  const ctx = buildContext(
    {
      dataset: {
        id,
        name: pkg.meta.name,
        kind: "demo",
        synthetic: pkg.synthetic,
        description: pkg.meta.description,
        eventCount: ingested.events.length,
        start: ingested.report.timeRange?.start ?? null,
        end: ingested.report.timeRange?.end ?? null,
      },
      events: ingested.events,
      templates: ingested.templates,
      report: ingested.report,
      truth: null,
    },
    evalCfg,
  );

  const { store, det } = ctx;
  const nW = store.nWindows;
  const baseW = Math.floor((store.baselineEndMs - store.start) / store.windowMs);
  const trainEndW = Math.max(baseW + 2, Math.floor(nW * 0.5));
  const valEndW = Math.max(trainEndW + 2, Math.floor(nW * 0.7));
  const horizonMs = evalCfg.forecastHorizonMinutes * 60_000;

  const isPosWindow = (w: number) => {
    const ws = store.start + w * store.windowMs;
    const we = ws + store.windowMs;
    return pkg.positiveRanges.some((r) => we > r.startMs && ws < r.endMs);
  };

  // Future-horizon label at window endMs: whether a fault occurs in (endMs, endMs + horizonMs]
  const isFutureFaultInHorizon = (_svc: string, endMs: number) =>
    pkg.positiveRanges.some((r) => r.endMs > endMs && r.startMs <= endMs + horizonMs);

  // Purge horizon targets at both boundaries (endpoints are inclusive).
  const embargo = Math.floor(horizonMs / store.windowMs) + 1;
  const trainSamples: LabeledWindowSample[] = buildSamplesFromStore(
    store,
    det,
    evalCfg,
    evalCfg.forecastHorizonMinutes,
    isFutureFaultInHorizon,
    id,
    { startW: baseW, endW: trainEndW - embargo },
  );
  const valSamples: LabeledWindowSample[] = buildSamplesFromStore(
    store,
    det,
    evalCfg,
    evalCfg.forecastHorizonMinutes,
    isFutureFaultInHorizon,
    id,
    { startW: trainEndW, endW: valEndW - embargo },
  );
  const trainedModel = trainCalibratedFailureModelSplit(
    trainSamples,
    valSamples,
    `${pkg.meta.name} (train w=${baseW}..${trainEndW}, val w=${trainEndW}..${valEndW})`,
  );

  const conf = {
    hybrid: { tp: 0, fp: 0, fn: 0, tn: 0, firstHit: null as number | null },
    ifOnly: { tp: 0, fp: 0, fn: 0, tn: 0, firstHit: null as number | null },
    statOnly: { tp: 0, fp: 0, fn: 0, tn: 0, firstHit: null as number | null },
    statThr: { tp: 0, fp: 0, fn: 0, tn: 0, firstHit: null as number | null },
  };
  const testProbPreds: { prob: number; label: 0 | 1 }[] = [];
  let rcCorrect = 0;
  let rcTotal = 0;

  const testStartMs = store.start + valEndW * store.windowMs;
  const block = pkg.blockLabels ? blockDetector(ingested.events, pkg.blockLabels,
    store.start + trainEndW * store.windowMs, testStartMs) : undefined;
  const testPositiveRange = pkg.positiveRanges.find((r) => r.endMs > testStartMs);
  const featCache: FeatureExtractCache = {
    dependsOn: buildAdjacency(evalCfg.dependencies).dependsOn,
    defsByService: new Map(),
    slopeByKey: new Map(),
  };

  for (let k = valEndW + 1; k <= nW; k++) {
    const w = k - 1;
    const t = k >= nW ? store.end : store.start + k * store.windowMs;
    const pos = isPosWindow(w);
    const c = coreAt(ctx, t);

    const hybridHit = c.incidents.some((i) => i.riskScore >= evalCfg.warningRiskThreshold) || c.anomalies.some((a) => a.severity !== "info" && a.ongoing);
    const ifHit = store.services.some((svc) => det.ml.scores.get(`${svc}|${w}`)?.anomalous === true);
    const statHit = c.anomalies.some((a) => a.severity !== "info" && a.ongoing && a.metric !== "multivariate_if");
    const staticHit = store.services.some((svc) => {
      const f = store.perService.get(svc)?.[w];
      if (!f) return false;
      const errRatio = f.count >= 5 ? f.errorCount / f.count : 0;
      const rt = f.metrics.response_time?.mean ?? 0;
      return errRatio >= 0.1 || rt >= 1000;
    });

    const record = (bucket: typeof conf.hybrid, hit: boolean) => {
      if (pos) hit ? bucket.tp++ : bucket.fn++;
      else hit ? bucket.fp++ : bucket.tn++;
      if (pos && hit && bucket.firstHit == null) bucket.firstHit = t;
    };

    record(conf.hybrid, hybridHit);
    record(conf.ifOnly, ifHit);
    record(conf.statOnly, statHit);
    record(conf.statThr, staticHit);

    if (trainedModel.calibrated && t + horizonMs <= store.end) {
      let maxProb: number | null = null;
      for (const svc of store.services) {
        const feat = extractCausalPredictionFeatures(store, det, c.anomalies, evalCfg, svc, w, evalCfg.forecastHorizonMinutes, featCache);
        if (feat) {
          const p = predictFailureProbability(trainedModel, feat.features);
          if (p != null) maxProb = maxProb == null ? p : Math.max(maxProb, p);
        }
      }
      if (maxProb != null) {
        testProbPreds.push({ prob: maxProb, label: isFutureFaultInHorizon("*", t) ? 1 : 0 });
      }
    }

    if (pos && pkg.meta.hasRootCauseTruth && testPositiveRange?.rootCauseService && c.incidents.length) {
      rcTotal++;
      const topInc = [...c.incidents].sort((a, b) => b.riskScore - a.riskScore)[0];
      if (topInc.hypotheses[0]?.service === testPositiveRange.rootCauseService) rcCorrect++;
    }
  }

  const summarize = (
    detector: DetectorComparisonMetrics["detector"],
    label: string,
    b: typeof conf.hybrid,
  ): DetectorComparisonMetrics => {
    const p = div(b.tp, b.tp + b.fp);
    const r = div(b.tp, b.tp + b.fn);
    const lead = b.firstHit != null && testPositiveRange ? round((testPositiveRange.endMs - b.firstHit) / 60000, 1) : null;
    return {
      detector,
      label,
      precision: p,
      recall: r,
      f1: calcF1(p, r),
      fpr: div(b.fp, b.fp + b.tn),
      meanLeadMin: lead,
      tp: b.tp,
      fp: b.fp,
      fn: b.fn,
      tn: b.tn,
    };
  };

  const calMetrics = trainedModel.calibrated
    ? computeCalibrationMetrics(testProbPreds)
    : { brierScore: null, ece: null, logLoss: null, prAuc: null };

  return {
    id,
    name: pkg.meta.name,
    format: pkg.meta.format,
    synthetic: pkg.synthetic,
    dataSource: pkg.dataSource,
    sourceDetail: pkg.sourceDetail,
    totalLines: pkg.totalLines,
    parsedRecords: ingested.events.length,
    split: {
      trainWindows: trainEndW,
      valWindows: valEndW - trainEndW,
      testWindows: nW - valEndW,
      trainEndMs: store.start + trainEndW * store.windowMs,
      valEndMs: testStartMs,
      testEndMs: store.end,
    },
    ...(block ? { blockDetection: block.metrics } : {}),
    detectors: [
      summarize("hybrid_ml_stat", "LogPulse Hybrid (ML + Statistical)", conf.hybrid),
      summarize("isolation_forest_only", "Isolation Forest (ML)", conf.ifOnly),
      summarize("statistical_only", "Robust Z-Score + Novelty (Stat)", conf.statOnly),
      summarize("static_threshold", "Static Threshold Baseline", conf.statThr),
    ],
    rootCauseAccuracy: pkg.meta.hasRootCauseTruth && rcTotal > 0 ? round(rcCorrect / rcTotal, 4) : null,
    probabilityCalibration: {
      calibrated: trainedModel.calibrated,
      ...(trainedModel.suppressionReason ? { suppressionReason: trainedModel.suppressionReason } : {}),
      brierScore: calMetrics.brierScore,
      ece: calMetrics.ece,
      prAuc: calMetrics.prAuc,
    },
    limitations: pkg.meta.limitations,
  };
}
