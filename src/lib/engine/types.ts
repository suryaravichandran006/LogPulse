/**
 * Canonical domain model for LogPulse AI.
 * Missing values are `null` / `undefined` - never fabricated defaults.
 */

export type LogSeverity = "debug" | "info" | "warn" | "error" | "fatal" | "unknown";

export const METRIC_NAMES = [
  "cpu_usage",
  "memory_usage",
  "disk_usage",
  "disk_io",
  "network_latency",
  "request_rate",
  "error_rate",
  "response_time",
  "queue_depth",
  "connection_pool_usage",
  "restart_count",
  "throughput",
  "gc_pause_ms",
] as const;
export type MetricName = (typeof METRIC_NAMES)[number];

export type EventType =
  | "request"
  | "error"
  | "upstream_error"
  | "timeout"
  | "retry"
  | "restart"
  | "deployment"
  | "metric"
  | "log";

export type AttrValue = string | number | boolean;

export interface LogEvent extends Partial<Record<MetricName, number>> {
  event_id: string;
  /** epoch milliseconds (UTC) */
  timestamp: number;
  observed_timestamp: number | null;
  service_name: string;
  component: string | null;
  environment: string | null;
  host: string | null;
  instance_id: string | null;
  severity: LogSeverity;
  message: string;
  message_template: string;
  template_id: string;
  event_type: EventType;
  error_code: string | null;
  trace_id: string | null;
  span_id: string | null;
  request_id: string | null;
  deployment_version: string | null;
  region: string | null;
  duration_ms: number | null;
  status_code: number | null;
  attributes: Record<string, AttrValue>;
  dataset_id: string;
  source_reference: string;
}

export interface LogTemplate {
  id: string;
  template: string;
  firstSeen: number;
  count: number;
  errorCount: number;
  warnCount: number;
  services: string[];
}

export interface RejectedRecord {
  line: number;
  reason: string;
  raw: string;
}

export interface IngestionReport {
  format: string;
  delimiter?: string;
  totalRecords: number;
  parsedRecords: number;
  rejectedRecords: number;
  duplicateRecords: number;
  missingTimestamps: number;
  missingServices: number;
  missingSeverity: number;
  services: string[];
  severityDistribution: Record<string, number>;
  timeRange: { start: number; end: number } | null;
  metricFields: string[];
  mapping: Record<string, string | null>;
  warnings: string[];
  rejectedSample: RejectedRecord[];
  redactions: number;
  synthetic: boolean;
}

export interface DatasetSummary {
  id: string;
  name: string;
  kind: "demo" | "upload";
  synthetic: boolean;
  description: string;
  eventCount: number;
  start: number | null;
  end: number | null;
  createdAt?: string;
  scenarioId?: string;
  /** UI viewport hint for demos (never used by analytics). */
  defaultAsOfMs?: number;
}

// ---------------------------------------------------------------- config

export interface ServiceConfig {
  tier: 0 | 1 | 2 | 3;
  sloLatencyMs: number;
  sloErrorRate: number;
  sloAvailability: number;
  label?: string;
}

export interface RiskWeights {
  anomalySeverity: number;
  deterioration: number;
  persistence: number;
  dependencyImpact: number;
  pressure: number;
  similarity: number;
}

export interface AnalysisConfig {
  version: string;
  sensitivity: number;
  windowMinutes: number;
  baselineMinutes: number;
  minSamplesPerWindow: number;
  minBaselineWindows: number;
  persistenceWindows: number;
  correlationGapMinutes: number;
  forecastHorizonMinutes: number;
  forecastWindows: number;
  riskWeights: RiskWeights;
  riskThresholds: { moderate: number; high: number; critical: number };
  warningRiskThreshold: number;
  services: Record<string, ServiceConfig>;
  dependencies: { from: string; to: string }[];
  redaction: { emails: boolean; customPatterns: string[] };
  retentionDays: number;
}

// ---------------------------------------------------------------- analysis

export type AnomalySeverity = "info" | "low" | "medium" | "high" | "critical";

export type AnomalyCategory =
  | "error_burst"
  | "novel_error_pattern"
  | "latency_degradation"
  | "resource_saturation"
  | "memory_growth"
  | "throughput_collapse"
  | "retry_storm"
  | "queue_accumulation"
  | "dependency_failure"
  | "service_instability"
  | "traffic_surge";

export interface Evidence {
  id: string;
  kind: "metric_window" | "log_events" | "template" | "deployment" | "trace" | "dependency" | "forecast";
  title: string;
  summary: string;
  service?: string;
  eventIds: string[];
  anomalyId?: string;
  series?: { t: number; v: number }[];
  metric?: string;
  window?: { start: number; end: number };
}

export interface Anomaly {
  id: string;
  service: string;
  category: AnomalyCategory;
  metric: string;
  startMs: number;
  endMs: number;
  confirmedAtMs: number;
  observed: number;
  expected: number;
  deviation: number;
  severity: AnomalySeverity;
  method: string;
  evidenceIds: string[];
  ongoing: boolean;
  windows: number;
  explanation: string;
  limitations: string[];
  benign?: boolean;
  mlScore?: number;
  featureAttributions?: { feature: string; contribution: number }[];
  seasonalAdjusted?: boolean;
  driftDetected?: boolean;
}

export type HypothesisType =
  | "memory_leak"
  | "connection_pool_exhaustion"
  | "cascading_failure"
  | "disk_exhaustion"
  | "deployment_regression"
  | "queue_backlog"
  | "dependency_degradation"
  | "unknown";

export interface HypothesisFactor {
  name: string;
  weight: number;
  value: number;
  note: string;
}

export interface RootCauseHypothesis {
  id: string;
  incidentId: string;
  service: string;
  type: HypothesisType;
  title: string;
  score: number;
  role: "root_cause_candidate" | "contributing_factor" | "downstream_symptom";
  factors: HypothesisFactor[];
  supportingEvidence: string[];
  contradictingEvidence: string[];
  explanation: string;
}

export interface BlastRadius {
  directlyAffected: string[];
  potentiallyAffected: string[];
  workflows: { name: string; status: "observed_impact" | "potential_impact"; services: string[] }[];
  propagationPath: string[];
  severity: "low" | "medium" | "high" | "critical";
  note: string;
}

export interface TimelineEntry {
  ts: number;
  kind: "anomaly_started" | "anomaly_confirmed" | "deployment" | "restart" | "prediction" | "error_burst" | "recovery";
  service: string;
  title: string;
  refId?: string;
  severity?: AnomalySeverity;
}

export type IncidentPhase = "emerging" | "predicted" | "detected";

export interface Incident {
  id: string;
  title: string;
  phase: IncidentPhase;
  severity: AnomalySeverity;
  riskScore: number;
  riskClass: RiskClass;
  failureProbability?: number | null;
  evidenceStrength: { label: "weak" | "moderate" | "strong"; index: number; notes: string[] };
  similarIncidents?: { id: string; title: string; dataset: string; similarity: number; rootCause: string }[];
  affectedServices: string[];
  anomalyIds: string[];
  firstObservedMs: number;
  confirmedAtMs: number;
  lastObservedMs: number;
  active: boolean;
  predictedWindow: { fromMs: number; toMs: number; service: string; metric: string } | null;
  hypotheses: RootCauseHypothesis[];
  timeline: TimelineEntry[];
  blastRadius: BlastRadius;
  alternatives: string[];
  limitations: string[];
  businessPriority: number;
  summary: string;
  recommendationIds: string[];
  graph: EvidenceGraph;
}

export type RiskClass = "low" | "moderate" | "high" | "critical";

export interface RiskFactorContribution {
  name: string;
  key: keyof RiskWeights;
  weight: number;
  value: number; // 0..1
  contribution: number; // points
  note: string;
}

export interface ProbabilityCalibration {
  modelVersion: string;
  trainedOn: string;
  calibrated: boolean;
  brierScore: number | null;
  ece: number | null;
  suppressionReason?: string;
}

export interface ServiceRisk {
  service: string;
  score: number;
  riskClass: RiskClass;
  factors: RiskFactorContribution[];
  evidenceStrength: number; // 0..100 (NOT a probability)
  failureProbability: number | null; // Calibrated P(incident within horizon) from trained ML model; null if insufficient data
  probabilityCalibration?: ProbabilityCalibration;
  dataSufficiency: "sufficient" | "limited" | "insufficient";
  missingTelemetryRatio?: number;
  notes: string[];
}

export interface Prediction {
  id: string;
  service: string;
  category: string;
  metric: string;
  riskScore: number;
  riskClass: RiskClass;
  failureProbability: number | null;
  horizonMinutes: number;
  status: "forecast" | "threshold_crossed" | "insufficient_data" | "unstable_trend";
  threshold: number | null;
  current: number | null;
  slopePerMin: number | null;
  etaWindow: { fromMs: number; toMs: number } | null;
  withinHorizon: boolean;
  uncertainty: string;
  contributingFactors: string[];
  evidenceIds: string[];
  method: string;
  dataSufficiency: string;
  series: { t: number; v: number }[];
  projection: { t: number; v: number; lo: number; hi: number }[];
  incidentId?: string;
}

export interface Recommendation {
  id: string;
  incidentId: string;
  action: string;
  rationale: string;
  evidenceIds: string[];
  priority: "P1" | "P2" | "P3";
  riskLevel: "investigation" | "low_risk_change" | "high_risk_intervention";
  expectedOutcome: string;
  sideEffects: string;
  prerequisites: string;
  owner: string;
  verification: string;
  rollback: string;
  requiresApproval: boolean;
  service: string;
}

export type HealthStatus = "healthy" | "degraded" | "at_risk" | "critical" | "unknown";

export interface ServiceHealth {
  service: string;
  label: string;
  tier: number;
  status: HealthStatus;
  risk: ServiceRisk;
  errorRate: number | null;
  latencyMs: number | null;
  cpu: number | null;
  memory: number | null;
  disk: number | null;
  queueDepth: number | null;
  poolUsage: number | null;
  requestRate: number | null;
  activeAnomalies: number;
  incidentIds: string[];
  upstream: string[]; // services this one depends on
  downstream: string[]; // services depending on this one
  lastAbnormalMs: number | null;
  lastDataMs: number | null;
  freshnessMin: number | null;
  slo: {
    latencyOk: boolean | null;
    errorOk: boolean | null;
    errorBudgetBurn: number | null;
    fastBurnRate5m: number | null;
    slowBurnRate1h: number | null;
    burnAlert: "none" | "slow_burn" | "fast_burn";
    errorBudgetRemainingPct: number | null;
    availability: number | null;
    availabilityTarget: number;
  };
  businessImpact?: {
    tierWeight: number;
    dependentCount: number;
    impactScore: number;
    workflowsAffected: string[];
  };
}

export interface GraphNode {
  id: string;
  type: "service" | "infrastructure" | "log_event" | "metric_anomaly" | "deployment" | "incident" | "hypothesis" | "recommendation";
  label: string;
  service?: string;
  severity?: AnomalySeverity;
  ts?: number;
  refId?: string;
  detail?: string;
}

export type EdgeType =
  | "depends_on"
  | "temporally_precedes"
  | "shares_trace"
  | "shares_error_signature"
  | "correlates_with"
  | "supports"
  | "contradicts"
  | "potentially_affects"
  | "recommended_for";

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  type: EdgeType;
  label?: string;
  inferred?: boolean;
  onPath?: boolean;
}

export interface EvidenceGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface TopologyEdge {
  from: string;
  to: string;
  source: "configured" | "inferred" | "both";
  support?: number;
}

export type AgentName =
  | "Log Intelligence Agent"
  | "Correlation & Root Cause Agent"
  | "Predictive Risk Agent"
  | "Remediation & Prevention Agent"
  | "Incident Advisor Agent";

export interface AgentTraceSpan {
  span: string;
  startedAtMs: number;
  durationMs: number;
  detail: string;
}

export interface AgentMessage {
  from: AgentName;
  to: AgentName;
  kind: "evidence_handoff" | "hypothesis_context" | "risk_signal" | "remediation_plan" | "advisor_query";
  itemCount: number;
  summary: string;
}

export interface AgentExecution {
  id: string;
  agent: AgentName;
  status: "pending" | "running" | "completed" | "failed" | "partial" | "skipped";
  startedAt: number;
  durationMs: number;
  inputCount: number;
  inputLabel: string;
  outputCount: number;
  outputLabel: string;
  algorithms: string[];
  summary: string;
  tools: string[];
  evidencePassed: number;
  warnings: string[];
  error?: string;
  retries: number;
  traceSpans?: AgentTraceSpan[];
  messagesOut?: AgentMessage[];
}

export interface AnalysisRun {
  runId: string;
  datasetId: string;
  configVersion: string;
  configHash: string;
  analyzedAt: string;
  asOfMs: number;
  status: "completed" | "partial" | "failed";
  algorithmVersion: string;
  inputSummary: string;
  outputSummary: string;
  warnings: string[];
  limitations: string[];
}

export interface BenignNote {
  service: string;
  startMs: number;
  endMs: number;
  title: string;
  explanation: string;
  anomalyIds: string[];
}

export interface ActivityEntry {
  ts: number;
  kind: "deployment" | "anomaly" | "error_burst" | "risk_escalation" | "prediction" | "recovery" | "restart";
  service: string;
  title: string;
  severity?: AnomalySeverity;
  refId?: string;
}

export interface AnalysisResult {
  run: AnalysisRun;
  dataset: DatasetSummary;
  rangeStart: number;
  rangeEnd: number;
  asOfMs: number;
  baselineEndMs: number;
  baselineReady: boolean;
  services: ServiceHealth[];
  anomalies: Anomaly[];
  incidents: Incident[];
  predictions: Prediction[];
  recommendations: Recommendation[];
  evidence: Record<string, Evidence>;
  topology: { nodes: { id: string; label: string; tier: number }[]; edges: TopologyEdge[] };
  riskTimeline: { ts: number; system: number; perService: Record<string, number>; incidents: number }[];
  activity: ActivityEntry[];
  benign: BenignNote[];
  agents: AgentExecution[];
  system: { health: HealthStatus; riskScore: number; riskClass: RiskClass; servicesAtRisk: number; activeIncidents: number; criticalAnomalies: number; coverage: number; thresholds?: { moderate: number; high: number; critical: number } };
  warnings: string[];
}

export interface GroundTruth {
  scenarioId: string;
  label: string;
  hasIncident: boolean;
  benign: boolean;
  rootCauseService: string | null;
  rootCauseType: HypothesisType | null;
  warningStartMs: number | null;
  onsetMs: number | null;
  recoveryEndMs: number | null;
  affectedServices: string[];
  baselineEndMs: number;
  notes: string;
}
