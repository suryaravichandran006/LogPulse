import crypto from "node:crypto";
import { getStore } from "@/db/provider";
import type { FeedbackRow, JobRecord, RecommendationApproval, UserRole, WorkflowRow } from "@/db/store";
import type { AnalysisConfig, DatasetSummary, LogEvent, LogTemplate } from "@/lib/engine/types";
import { configHash, defaultConfig, validateConfig } from "@/lib/engine/config";
import { buildDemoInput, demoScenarioId, demoSummaries } from "@/lib/engine/demo";
import { ingestText, IngestError, type Mapping } from "@/lib/engine/ingest";
import { buildContext, type DatasetInput, type PipelineContext } from "@/lib/engine/orchestrator";
import { aggregateEvaluation, evaluateScenario, type EvaluationResult } from "@/lib/engine/evaluate";
import { redactUnknown } from "@/lib/engine/redact";
import { SCENARIOS } from "@/lib/engine/scenarios";
import { incCounter } from "@/lib/server/metrics";

export type { WorkflowRow, RecommendationApproval };

// -------------------------------------------------------------- settings (org-scoped)

export async function getConfig(orgId = "org-default"): Promise<AnalysisConfig> {
  try {
    const store = await getStore();
    const saved = await store.getSettings(orgId);
    if (saved) return validateConfig(saved, defaultConfig()).config;
  } catch {
    /* fall back to defaults */
  }
  return defaultConfig();
}

export async function saveConfig(
  orgId: string,
  patch: unknown,
  actor: { id?: string | null; email?: string | null } = {},
): Promise<{ config: AnalysisConfig; errors: string[] }> {
  const cur = await getConfig(orgId);
  const { config, errors } = validateConfig(patch, cur);
  if (errors.length) return { config: cur, errors };
  config.version = `cfg-${Date.now().toString(36)}`;
  const store = await getStore();
  await store.saveSettings(orgId, config, actor, redactUnknown({ patch: patch as object, from: cur.version, to: config.version }, config.redaction));
  return { config, errors: [] };
}

export async function resetConfig(orgId: string, actor: { id?: string | null; email?: string | null } = {}): Promise<AnalysisConfig> {
  const config = defaultConfig();
  const store = await getStore();
  await store.saveSettings(orgId, config, actor, { reset: true });
  return config;
}

export async function configAuditLog(orgId = "org-default") {
  const store = await getStore();
  return store.listConfigAudit(orgId, 20);
}

// -------------------------------------------------------------- datasets & bounded cache

function templatesOf(events: LogEvent[]): LogTemplate[] {
  const m = new Map<string, LogTemplate>();
  for (const e of events) {
    if (e.event_type === "metric") continue;
    let t = m.get(e.template_id);
    if (!t) m.set(e.template_id, (t = { id: e.template_id, template: e.message_template, firstSeen: e.timestamp, count: 0, errorCount: 0, warnCount: 0, services: [] }));
    t.count++;
    if (e.severity === "error" || e.severity === "fatal") t.errorCount++;
    if (e.severity === "warn") t.warnCount++;
    if (!t.services.includes(e.service_name)) t.services.push(e.service_name);
  }
  return [...m.values()];
}

export async function listDatasets(orgId = "org-default"): Promise<DatasetSummary[]> {
  const demos = demoSummaries();
  let uploads: DatasetSummary[] = [];
  try {
    const store = await getStore();
    uploads = await store.listDatasets(orgId);
  } catch {
    /* fallback to demos */
  }
  return [...demos, ...uploads];
}

async function loadUpload(orgId: string, id: string): Promise<DatasetInput | null> {
  const store = await getStore();
  const found = await store.getDataset(orgId, id);
  if (!found) return null;
  return {
    dataset: found.meta.summary,
    events: found.events,
    templates: templatesOf(found.events),
    report: found.meta.report,
    truth: null,
  };
}

const g = globalThis as typeof globalThis & {
  __lpCtx?: Map<string, PipelineContext>;
  __lpEval?: Map<string, EvaluationResult>;
  __lpJobAborts?: Map<string, AbortController>;
};
const ctxCache = (g.__lpCtx ??= new Map());
const evalCache = (g.__lpEval ??= new Map());
const jobAborts = (g.__lpJobAborts ??= new Map());

export async function getContext(orgId: string, datasetId: string, config: AnalysisConfig): Promise<PipelineContext | null> {
  const sc = demoScenarioId(datasetId);
  const scope = sc ? "shared-demo" : orgId;
  const key = `${scope}|${datasetId}|${configHash(config)}`;
  const hit = ctxCache.get(key);
  if (hit) {
    // LRU touch
    ctxCache.delete(key);
    ctxCache.set(key, hit);
    incCounter("analysisCacheHits");
    return hit;
  }
  incCounter("analysisCacheMisses");
  let input: DatasetInput | null = null;
  if (sc) input = buildDemoInput(sc, config);
  else input = await loadUpload(orgId, datasetId);
  if (!input) return null;
  const ctx = buildContext(input, config);
  ctxCache.set(key, ctx);
  if (ctxCache.size > 10) ctxCache.delete(ctxCache.keys().next().value as string);
  return ctx;
}

export function invalidateDataset(orgId: string, datasetId: string) {
  for (const k of [...ctxCache.keys()]) {
    if (k.startsWith(`${orgId}|${datasetId}|`) || k.startsWith(`shared-demo|${datasetId}|`)) ctxCache.delete(k);
  }
}

export async function createUpload(
  orgId: string,
  opts: { name: string; filename: string; content: string; mapping?: Mapping; retentionDays?: number },
  config: AnalysisConfig,
  actorId?: string | null,
) {
  const id = `ds_${crypto.randomUUID().slice(0, 12)}`;
  const res = ingestText(opts.content, {
    datasetId: id,
    filename: opts.filename,
    mapping: opts.mapping,
    redaction: config.redaction,
    defaultYear: new Date().getUTCFullYear(),
  });
  if (!res.events.length) {
    incCounter("ingestRejected", res.report.rejectedRecords);
    throw new IngestError(`No valid records could be parsed (${res.report.rejectedRecords} rejected). ${res.report.rejectedSample[0]?.reason ?? ""}`.trim(), 422);
  }
  incCounter("ingestEvents", res.events.length);
  incCounter("ingestRejected", res.report.rejectedRecords);
  const rawRetention = opts.retentionDays ?? config.retentionDays;
  if (!Number.isFinite(Number(rawRetention)) || Number(rawRetention) < 1 || Number(rawRetention) > 365) {
    throw new IngestError("retentionDays must be an integer between 1 and 365", 400);
  }
  const retentionDays = Math.round(Number(rawRetention));
  const expiresAt = new Date(Date.now() + retentionDays * 86400_000).toISOString();
  const summary: DatasetSummary = {
    id,
    name: opts.name.slice(0, 120) || opts.filename,
    kind: "upload",
    synthetic: false,
    description: `Uploaded ${res.report.format.toUpperCase()} file “${opts.filename.slice(0, 80)}”`,
    eventCount: res.events.length,
    start: res.report.timeRange?.start ?? null,
    end: res.report.timeRange?.end ?? null,
  };
  const store = await getStore();
  await store.createDataset(
    {
      id,
      orgId,
      name: summary.name,
      eventCount: res.events.length,
      report: res.report,
      summary,
      retentionDays,
      createdBy: actorId ?? null,
      expiresAt,
    },
    res.events,
  );
  return { summary, report: res.report };
}

export async function deleteDataset(orgId: string, id: string) {
  const store = await getStore();
  const ok = await store.deleteDataset(orgId, id);
  invalidateDataset(orgId, id);
  return ok;
}

export async function purgeRetention(orgId: string) {
  const store = await getStore();
  const purged = await store.purgeExpiredDatasets(orgId);
  for (const id of purged.deletedIds) invalidateDataset(orgId, id);
  return purged;
}

// -------------------------------------------------------------- incident workflow, approvals & feedback

export async function getWorkflow(orgId: string, datasetId: string): Promise<Record<string, WorkflowRow>> {
  try {
    const store = await getStore();
    return await store.getWorkflow(orgId, datasetId);
  } catch {
    return {};
  }
}

const STATUSES = ["auto", "investigating", "mitigated", "resolved", "dismissed"];
const APPROVAL_STATUSES = ["pending", "approved", "rejected", "simulated"] as const;

export async function patchWorkflow(
  orgId: string,
  datasetId: string,
  incidentId: string,
  body: {
    status?: string;
    owner?: string | null;
    note?: string;
    reviewRec?: { id: string; reviewed: boolean };
    approveRec?: { id: string; status: (typeof APPROVAL_STATUSES)[number]; comment?: string };
  },
  actor: { id?: string | null; email?: string | null; role?: UserRole } = {},
) {
  if (body.status !== undefined && !STATUSES.includes(body.status)) throw new IngestError(`status must be one of ${STATUSES.join(", ")}`);
  if (body.owner && body.owner.length > 80) throw new IngestError("owner too long");
  if (body.note && body.note.length > 2000) throw new IngestError("note too long");
  if (body.approveRec && !APPROVAL_STATUSES.includes(body.approveRec.status)) {
    throw new IngestError(`approval status must be one of ${APPROVAL_STATUSES.join(", ")}`);
  }

  const cur = (await getWorkflow(orgId, datasetId))[incidentId] ?? {
    status: "auto",
    owner: null,
    notes: [],
    reviewedRecs: [],
    approvals: {},
    updatedAt: "",
  };
  const notes = body.note?.trim()
    ? [...cur.notes, { at: new Date().toISOString(), text: body.note.trim(), author: actor.email ?? undefined }]
    : cur.notes;
  let reviewed = cur.reviewedRecs;
  if (body.reviewRec) {
    reviewed = body.reviewRec.reviewed
      ? [...new Set([...reviewed, body.reviewRec.id])]
      : reviewed.filter((x) => x !== body.reviewRec!.id);
  }
  const approvals: Record<string, RecommendationApproval> = { ...(cur.approvals ?? {}) };
  if (body.approveRec) {
    approvals[body.approveRec.id] = {
      status: body.approveRec.status,
      by: actor.email ?? actor.id ?? "operator",
      role: actor.role ?? "sre",
      at: new Date().toISOString(),
      comment: body.approveRec.comment?.slice(0, 500),
    };
    if (body.approveRec.status === "approved" || body.approveRec.status === "simulated") {
      reviewed = [...new Set([...reviewed, body.approveRec.id])];
    }
  }
  const store = await getStore();
  return store.upsertWorkflow(orgId, datasetId, incidentId, {
    status: body.status ?? cur.status,
    owner: body.owner === undefined ? cur.owner : body.owner,
    notes,
    reviewedRecs: reviewed,
    approvals,
    updatedBy: actor.email ?? actor.id ?? null,
  });
}

export const FEEDBACK_LABELS = [
  "true_positive",
  "false_positive",
  "incorrect_root_cause",
  "useful_recommendation",
  "unhelpful_recommendation",
  "confirmed_incident",
  "dismissed_incident",
];

export async function addFeedback(
  orgId: string,
  f: { datasetId: string; targetType: string; targetId: string; label: string; comment?: string },
  actorId?: string | null,
) {
  if (!FEEDBACK_LABELS.includes(f.label)) throw new IngestError(`label must be one of ${FEEDBACK_LABELS.join(", ")}`);
  if (!/^[\w.:\-]{1,120}$/.test(f.targetId) || !/^[\w]{1,30}$/.test(f.targetType)) throw new IngestError("invalid target");
  const store = await getStore();
  await store.addFeedback({
    orgId,
    datasetId: f.datasetId,
    targetType: f.targetType,
    targetId: f.targetId,
    label: f.label,
    comment: f.comment?.slice(0, 1000) ?? null,
    actorId: actorId ?? null,
  });
}

export async function listFeedback(orgId: string, datasetId?: string): Promise<FeedbackRow[]> {
  const store = await getStore();
  return store.listFeedback(orgId, datasetId);
}

export function summarizeFeedbackInsights(items: FeedbackRow[]) {
  const counts: Record<string, number> = {};
  for (const it of items) counts[it.label] = (counts[it.label] ?? 0) + 1;
  const fp = counts.false_positive ?? 0;
  const tp = (counts.true_positive ?? 0) + (counts.confirmed_incident ?? 0);
  const rcErr = counts.incorrect_root_cause ?? 0;
  const suggestions: string[] = [];
  if (fp >= 2 && fp > tp) {
    suggestions.push("Elevated false-positive feedback: consider raising persistenceWindows (e.g. +1) or lowering sensitivity by 1 in Settings.");
  }
  if (rcErr >= 2) {
    suggestions.push("Multiple incorrect root-cause reports: inspect configured dependency edges in Settings -> Topology.");
  }
  if (!suggestions.length && items.length > 0) {
    suggestions.push("Feedback distribution is balanced; no threshold adjustment recommended yet.");
  }
  return { counts, total: items.length, suggestions };
}

// -------------------------------------------------------------- analysis runs, evaluation & background jobs

export async function recordRun(orgId: string, run: { runId: string; datasetId: string; configHash: string }, summary: object) {
  try {
    const store = await getStore();
    await store.recordAnalysisRun(orgId, { id: run.runId, datasetId: run.datasetId, configHash: run.configHash, summary });
  } catch {
    /* best effort */
  }
}

export async function getRun(orgId: string, id: string) {
  const store = await getStore();
  return store.getAnalysisRun(orgId, id);
}

export async function listRuns(orgId: string, datasetId?: string) {
  const store = await getStore();
  return store.listAnalysisRuns(orgId, datasetId);
}

export async function runEvaluation(orgId: string, config: AnalysisConfig, signal?: AbortSignal, onProgress?: (pct: number, msg: string) => void): Promise<EvaluationResult> {
  incCounter("evaluationRuns");
  const list = [];
  const contexts: { ctx: PipelineContext; truth: NonNullable<DatasetInput["truth"]> }[] = [];
  for (let i = 0; i < SCENARIOS.length; i++) {
    if (signal?.aborted) throw new Error("Evaluation cancelled");
    const s = SCENARIOS[i];
    onProgress?.(Math.round(((i + 0.5) / (SCENARIOS.length + 1)) * 100), `Evaluating ${s.name}`);
    const ctx = await getContext(orgId, s.datasetId, config);
    if (!ctx?.input.truth) continue;
    contexts.push({ ctx, truth: ctx.input.truth });
    list.push(evaluateScenario(ctx, ctx.input.truth, s.name, config));
    if (onProgress) await new Promise((r) => setImmediate(r));
  }
  onProgress?.(90, "Running LogHub (HDFS/BGL/OpenStack) & calibration evaluation");
  if (signal?.aborted) throw new Error("Evaluation cancelled");
  const result = aggregateEvaluation(list, config, contexts);
  result.configHash = configHash(config);
  const cacheKey = `${orgId}|${result.configHash}`;
  evalCache.delete(cacheKey);
  evalCache.set(cacheKey, result);
  if (evalCache.size > 16) {
    const oldest = evalCache.keys().next().value;
    if (oldest) evalCache.delete(oldest);
  }
  const store = await getStore();
  await store.saveEvaluation(orgId, result.configHash, result);
  onProgress?.(100, "Completed");
  return result;
}

export async function getEvaluation(orgId: string, config: AnalysisConfig): Promise<EvaluationResult | null> {
  const h = configHash(config);
  const cacheKey = `${orgId}|${h}`;
  const hit = evalCache.get(cacheKey);
  if (hit) return hit;
  try {
    const store = await getStore();
    const res = await store.getLatestEvaluation(orgId, h);
    if (res) {
      const r = res as EvaluationResult;
      evalCache.set(cacheKey, r);
      return r;
    }
  } catch {
    /* ignore */
  }
  return null;
}

export async function startEvaluationJob(orgId: string, config: AnalysisConfig, actorId?: string | null): Promise<JobRecord> {
  const store = await getStore();
  const id = `job_${crypto.randomUUID().slice(0, 12)}`;
  const ac = new AbortController();
  jobAborts.set(id, ac);
  const job = await store.createJob({
    id,
    orgId,
    kind: "evaluation",
    status: "running",
    progress: 5,
    message: "Starting chronological & LogHub evaluation",
    result: null,
    error: null,
    createdBy: actorId ?? null,
  });

  setTimeout(async () => {
    try {
      const res = await runEvaluation(orgId, config, ac.signal, (pct, msg) => {
        store.updateJob(orgId, id, { progress: pct, message: msg }).catch(() => {});
      });
      if (!ac.signal.aborted) {
        await store.updateJob(orgId, id, { status: "completed", progress: 100, message: "Evaluation complete", result: { configHash: res.configHash, scenarios: res.aggregate.scenarios } });
      }
    } catch (e) {
      const aborted = ac.signal.aborted;
      await store.updateJob(orgId, id, { status: aborted ? "cancelled" : "failed", error: (e as Error).message, message: aborted ? "Cancelled by operator" : "Evaluation failed" });
    } finally {
      jobAborts.delete(id);
    }
  }, 10);

  return job;
}

export async function cancelJob(orgId: string, jobId: string): Promise<JobRecord | null> {
  const store = await getStore();
  const cur = await store.getJob(orgId, jobId);
  if (!cur) return null;
  if (cur.status === "completed" || cur.status === "failed" || cur.status === "cancelled") return cur;
  const ac = jobAborts.get(jobId);
  if (ac) ac.abort();
  return store.updateJob(orgId, jobId, { status: "cancelled", message: "Cancelled by operator" });
}

export async function getJob(orgId: string, jobId: string) {
  const store = await getStore();
  return store.getJob(orgId, jobId);
}

export async function listJobs(orgId: string) {
  const store = await getStore();
  return store.listJobs(orgId);
}

export async function resetDemoState(orgId = "org-default") {
  const store = await getStore();
  await store.deleteDemoWorkflowAndFeedback(orgId);
  for (const k of [...ctxCache.keys()]) if (k.includes("|demo-") || k.includes("|loghub-")) ctxCache.delete(k);
}
