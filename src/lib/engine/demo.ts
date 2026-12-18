import type { AnalysisConfig, DatasetSummary, GroundTruth } from "./types";
import { SCENARIOS, generateScenario, type RawRecord } from "./scenarios";
import { ingestParsed, ingestText } from "./ingest";
import { buildLogHubBenchmark, LOGHUB_DATASETS, type LogHubDatasetId } from "./loghub";
import type { DatasetInput } from "./orchestrator";

const rawCache = new Map<string, { records: RawRecord[]; truth: GroundTruth }>();

export const DEMO_DEFAULT_ID = "demo-memory-leak";

export function demoScenarioId(datasetId: string): string | null {
  if (datasetId.startsWith("demo-")) return datasetId.slice(5);
  if (datasetId.startsWith("loghub-")) return datasetId;
  return null;
}

export function demoSummaries(): DatasetSummary[] {
  const syn: DatasetSummary[] = SCENARIOS.map((s) => ({
    id: s.datasetId,
    name: s.name,
    kind: "demo",
    synthetic: true,
    description: s.description,
    eventCount: 0,
    start: null,
    end: null,
    scenarioId: s.id,
  }));
  const lh: DatasetSummary[] = LOGHUB_DATASETS.map((d) => ({
    id: d.id,
    name: d.name,
    kind: "demo",
    synthetic: false,
    description: `${d.description} (LogHub schema benchmark)`,
    eventCount: 0,
    start: null,
    end: null,
    scenarioId: d.id,
  }));
  return [...syn, ...lh];
}

export function getScenarioTruth(scenarioId: string): GroundTruth | null {
  if (scenarioId.startsWith("loghub-")) {
    const pkg = buildLogHubBenchmark(scenarioId as LogHubDatasetId);
    const first = pkg.positiveRanges[0];
    const last = pkg.positiveRanges[pkg.positiveRanges.length - 1];
    return {
      scenarioId,
      label: pkg.meta.name,
      hasIncident: pkg.positiveRanges.length > 0,
      benign: false,
      rootCauseService: first?.rootCauseService ?? null,
      rootCauseType: null,
      warningStartMs: first?.startMs ?? null,
      onsetMs: first ? first.startMs + 10 * 60000 : null,
      recoveryEndMs: last?.endMs ?? null,
      affectedServices: first?.rootCauseService ? [first.rootCauseService] : [],
      baselineEndMs: (first?.startMs ?? 0) - 50 * 60000,
      notes: pkg.meta.limitations.join(" "),
    };
  }
  return loadRaw(scenarioId)?.truth ?? null;
}

function loadRaw(scenarioId: string) {
  let hit = rawCache.get(scenarioId);
  if (!hit) {
    const g = generateScenario(scenarioId);
    if (!g) return null;
    hit = { records: g.records, truth: g.truth };
    rawCache.set(scenarioId, hit);
  }
  return hit;
}

/** Runs the synthetic or LogHub raw records through the real ingestion pipeline (parse, redact, normalise, template). */
export function buildDemoInput(scenarioId: string, config: AnalysisConfig): DatasetInput | null {
  if (scenarioId.startsWith("loghub-")) {
    const id = scenarioId as LogHubDatasetId;
    const meta = LOGHUB_DATASETS.find((d) => d.id === id);
    if (!meta) return null;
    const pkg = buildLogHubBenchmark(id);
    const res = ingestText(pkg.rawLogText, {
      datasetId: id,
      filename: `${id}.log`,
      redaction: config.redaction,
      defaultYear: id === "loghub-hdfs" ? 2008 : id === "loghub-bgl" ? 2005 : 2017,
      synthetic: false,
    });
    const dataset: DatasetSummary = {
      id,
      name: meta.name,
      kind: "demo",
      synthetic: false,
      description: meta.description,
      eventCount: res.events.length,
      start: res.report.timeRange?.start ?? null,
      end: res.report.timeRange?.end ?? null,
      scenarioId: id,
      defaultAsOfMs: res.report.timeRange ? res.report.timeRange.end - 30 * 60000 : undefined,
    };
    return { dataset, events: res.events, templates: res.templates, report: res.report, truth: getScenarioTruth(id) };
  }
  const raw = loadRaw(scenarioId);
  const meta = SCENARIOS.find((s) => s.id === scenarioId);
  if (!raw || !meta) return null;
  const parsed = { format: "jsonl (synthetic generator)", records: raw.records.map((r, i) => ({ line: i + 1, raw: r as Record<string, unknown>, rawText: "" })), rejected: [], totalLines: raw.records.length };
  const res = ingestParsed(parsed, { datasetId: meta.datasetId, filename: `${scenarioId}.jsonl`, redaction: config.redaction, synthetic: true });
  const dataset: DatasetSummary = {
    id: meta.datasetId, name: meta.name, kind: "demo", synthetic: true, description: meta.description, eventCount: res.events.length,
    start: res.report.timeRange?.start ?? null, end: res.report.timeRange?.end ?? null, scenarioId,
    defaultAsOfMs: raw.truth.onsetMs != null ? raw.truth.onsetMs + 15 * 60000 : raw.truth.warningStartMs != null ? raw.truth.warningStartMs + 30 * 60000 : undefined,
  };
  return { dataset, events: res.events, templates: res.templates, report: res.report, truth: raw.truth };
}
