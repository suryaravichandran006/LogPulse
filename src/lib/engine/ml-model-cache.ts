/**
 * Leak-free cached trained failure-probability model provider.
 * Trains Logistic Regression + Platt Scaling strictly on scenarios OTHER than the target dataset
 * (Leave-One-Dataset-Out) so test data and future windows never enter parameter estimation.
 */
import type { AnalysisConfig } from "./types";
import { configHash } from "./config";
import { buildDemoInput } from "./demo";
import { anomaliesAsOf, detect } from "./detect";
import { buildFeatureStore } from "./features";
import { buildSamplesFromStore, trainCalibratedFailureModel, type LabeledWindowSample, type TrainedFailureModel } from "./ml-predict";
import { SCENARIOS } from "./scenarios";

const g = globalThis as typeof globalThis & {
  __lpMlModels?: Map<string, TrainedFailureModel>;
  __lpMlSamples?: Map<string, LabeledWindowSample[]>;
};
const modelCache = (g.__lpMlModels ??= new Map());
const sampleCache = (g.__lpMlSamples ??= new Map());

function samplesForScenario(scId: string, cfgHash: string, config: AnalysisConfig): LabeledWindowSample[] {
  const k = `${cfgHash}|${scId}`;
  const hit = sampleCache.get(k);
  if (hit) return hit;

  const input = buildDemoInput(scId, config);
  if (!input?.truth) return [];
  const store = buildFeatureStore(input.events, input.templates, config);
  const det = detect(store, config);
  const endAnoms = anomaliesAsOf(store, det, config, store.end).anomalies;
  const truth = input.truth;
  const samples = buildSamplesFromStore(
    store,
    det,
    endAnoms,
    config,
    config.forecastHorizonMinutes,
    (svc, endMs) =>
      truth.hasIncident &&
      truth.warningStartMs != null &&
      truth.recoveryEndMs != null &&
      truth.affectedServices.includes(svc) &&
      endMs > truth.warningStartMs &&
      endMs <= truth.recoveryEndMs + config.forecastHorizonMinutes * 60000,
    scId,
  );
  sampleCache.set(k, samples);
  if (sampleCache.size > 32) {
    const oldest = sampleCache.keys().next().value;
    if (oldest) sampleCache.delete(oldest);
  }
  return samples;
}

export function getTrainedFailureModel(targetDatasetId: string, config: AnalysisConfig): TrainedFailureModel {
  const excludeScenario = targetDatasetId.startsWith("demo-") ? targetDatasetId.slice(5) : targetDatasetId;
  const cfgHash = configHash(config);
  const key = `${cfgHash}|${excludeScenario}`;
  const hit = modelCache.get(key);
  if (hit) return hit;

  const trainSamples: LabeledWindowSample[] = [];
  for (const sc of SCENARIOS) {
    if (sc.id === excludeScenario) continue;
    trainSamples.push(...samplesForScenario(sc.id, cfgHash, config));
  }

  const model = trainCalibratedFailureModel(trainSamples, `7 labeled scenarios (excluding ${excludeScenario})`);
  modelCache.set(key, model);
  if (modelCache.size > 16) {
    const oldest = modelCache.keys().next().value;
    if (oldest) modelCache.delete(oldest);
  }
  return model;
}
