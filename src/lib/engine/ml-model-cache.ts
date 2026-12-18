/**
 * Leak-free cached trained failure-probability model provider.
 * Trains Logistic Regression + Platt Scaling strictly on scenarios OTHER than the target dataset
 * (Leave-One-Scenario-Out), using disjoint scenario subsets for LR fitting vs Platt calibration
 * so neither test data nor training data ever contaminates calibration.
 */
import type { AnalysisConfig, GroundTruth } from "./types";
import { configHash } from "./config";
import { buildDemoInput } from "./demo";
import { detect } from "./detect";
import { buildFeatureStore } from "./features";
import {
  buildSamplesFromStore, trainCalibratedFailureModelSplit, type LabeledWindowSample, type TrainedFailureModel,
} from "./ml-predict";
import { SCENARIOS } from "./scenarios";

const g = globalThis as typeof globalThis & {
  __lpMlModels?: Map<string, TrainedFailureModel>;
  __lpMlSamples?: Map<string, { samples: LabeledWindowSample[]; hasIncident: boolean }>;
};
const modelCache = (g.__lpMlModels ??= new Map());
const sampleCache = (g.__lpMlSamples ??= new Map());

/**
 * True when an actual failure onset occurs within (windowEndMs, windowEndMs + horizonMs]
 * or is actively failing prior to recoveryEndMs. Never positive after recoveryEndMs.
 */
export function isFailureWithinHorizon(truth: GroundTruth, service: string, windowEndMs: number, horizonMs: number): boolean {
  if (!truth.hasIncident || !truth.affectedServices.includes(service)) return false;
  const failureStart = truth.onsetMs ?? truth.warningStartMs;
  if (failureStart == null) return false;
  if (truth.recoveryEndMs != null && windowEndMs >= truth.recoveryEndMs) return false;
  return failureStart <= windowEndMs + horizonMs;
}

function samplesForScenario(scId: string, cfgHash: string, config: AnalysisConfig): { samples: LabeledWindowSample[]; hasIncident: boolean } {
  const k = `${cfgHash}|${scId}`;
  const hit = sampleCache.get(k);
  if (hit) return hit;

  const input = buildDemoInput(scId, config);
  if (!input?.truth) return { samples: [], hasIncident: false };
  const store = buildFeatureStore(input.events, input.templates, config);
  const det = detect(store, config);
  const truth = input.truth;
  const horizonMs = config.forecastHorizonMinutes * 60000;
  const samples = buildSamplesFromStore(
    store,
    det,
    config,
    config.forecastHorizonMinutes,
    (svc, endMs) => isFailureWithinHorizon(truth, svc, endMs, horizonMs),
    scId,
  );
  const entry = { samples, hasIncident: truth.hasIncident };
  sampleCache.set(k, entry);
  if (sampleCache.size > 32) {
    const oldest = sampleCache.keys().next().value;
    if (oldest) sampleCache.delete(oldest);
  }
  return entry;
}

export function getTrainedFailureModel(targetDatasetId: string, config: AnalysisConfig): TrainedFailureModel {
  const excludeScenario = targetDatasetId.startsWith("demo-") ? targetDatasetId.slice(5) : targetDatasetId;
  const cfgHash = configHash(config);
  const key = `${cfgHash}|${excludeScenario}`;
  const hit = modelCache.get(key);
  if (hit) {
    modelCache.delete(key);
    modelCache.set(key, hit);
    return hit;
  }

  const others = SCENARIOS.filter((sc) => sc.id !== excludeScenario).map((sc) => ({
    id: sc.id,
    ...samplesForScenario(sc.id, cfgHash, config),
  }));
  const incOthers = others.filter((o) => o.hasIncident);
  const benignOthers = others.filter((o) => !o.hasIncident);

  // Disjoint scenario split: 2 incident scenarios for independent Platt validation, remaining for LR fit
  const valScenarios = new Set(incOthers.slice(-2).map((o) => o.id));
  const trainSamples: LabeledWindowSample[] = [];
  const valSamples: LabeledWindowSample[] = [];
  for (const o of [...incOthers, ...benignOthers]) {
    if (valScenarios.has(o.id)) valSamples.push(...o.samples);
    else trainSamples.push(...o.samples);
  }

  const model = trainCalibratedFailureModelSplit(
    trainSamples,
    valSamples,
    `LOSO disjoint split (${others.length - valScenarios.size} train / ${valScenarios.size} val scenarios, excluding ${excludeScenario})`,
  );
  modelCache.set(key, model);
  if (modelCache.size > 16) {
    const oldest = modelCache.keys().next().value;
    if (oldest) modelCache.delete(oldest);
  }
  return model;
}
