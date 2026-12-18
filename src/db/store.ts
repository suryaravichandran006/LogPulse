import type { AnalysisConfig, DatasetSummary, IngestionReport, LogEvent } from "@/lib/engine/types";

export type UserRole = "admin" | "sre" | "analyst" | "viewer";

export interface OrganizationRecord {
  id: string;
  name: string;
  slug: string;
  retentionDays: number;
  createdAt: string;
}

export interface UserRecord {
  id: string;
  orgId: string;
  email: string;
  name: string;
  role: UserRole;
  passwordHash: string | null;
  oidcSub: string | null;
  active: boolean;
  createdAt: string;
}

export interface SessionRecord {
  id: string;
  userId: string;
  orgId: string;
  role: UserRole;
  tokenHash: string;
  expiresAt: string;
  createdAt: string;
  lastSeenAt: string;
  ip: string | null;
  userAgent: string | null;
}

export interface WorkflowNote {
  at: string;
  text: string;
  author?: string;
}

export interface RecommendationApproval {
  status: "pending" | "approved" | "rejected" | "simulated";
  by: string;
  role: UserRole;
  at: string;
  comment?: string;
}

export interface WorkflowRow {
  status: string;
  owner: string | null;
  notes: WorkflowNote[];
  reviewedRecs: string[];
  approvals: Record<string, RecommendationApproval>;
  updatedBy?: string | null;
  updatedAt: string;
}

export interface FeedbackRow {
  id: number;
  orgId: string;
  datasetId: string;
  targetType: string;
  targetId: string;
  label: string;
  comment: string | null;
  actorId: string | null;
  createdAt: string;
}

export interface AuditLogRow {
  id: number;
  orgId: string;
  actorId: string | null;
  actorEmail: string | null;
  actorRole: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  status: string;
  ip: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface ConfigAuditRow {
  id: number;
  orgId: string;
  actorId: string | null;
  actorEmail: string | null;
  changedAt: string;
  changes: unknown;
}

export interface JobRecord {
  id: string;
  orgId: string;
  kind: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  progress: number;
  message: string;
  result: unknown;
  error: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoredDataset {
  id: string;
  orgId: string;
  name: string;
  eventCount: number;
  report: IngestionReport;
  summary: DatasetSummary;
  retentionDays: number;
  createdBy: string | null;
  createdAt: string;
  expiresAt: string | null;
}

export interface PersistenceStore {
  mode: "postgres" | "local";
  healthCheck(): Promise<{ ok: boolean; mode: "postgres" | "local"; detail?: string }>;

  // Organizations & Users & Sessions
  listOrganizations(): Promise<OrganizationRecord[]>;
  getOrganization(id: string): Promise<OrganizationRecord | null>;
  upsertOrganization(org: Omit<OrganizationRecord, "createdAt">): Promise<OrganizationRecord>;

  listUsers(orgId?: string): Promise<UserRecord[]>;
  getUserById(id: string): Promise<UserRecord | null>;
  getUserByEmail(email: string): Promise<UserRecord | null>;
  getUserByOidcSub(sub: string): Promise<UserRecord | null>;
  upsertUser(user: Omit<UserRecord, "createdAt">): Promise<UserRecord>;
  updateUserRole(userId: string, orgId: string, role: UserRole, active?: boolean): Promise<UserRecord | null>;

  createSession(session: Omit<SessionRecord, "createdAt" | "lastSeenAt">): Promise<SessionRecord>;
  getSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
  touchSession(id: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  deleteExpiredSessions(): Promise<number>;

  // Settings & Config Audit
  getSettings(orgId: string): Promise<AnalysisConfig | null>;
  saveSettings(orgId: string, config: AnalysisConfig, actor: { id?: string | null; email?: string | null }, changes: unknown): Promise<void>;
  listConfigAudit(orgId: string, limit?: number): Promise<ConfigAuditRow[]>;

  // Audit log
  appendAudit(entry: Omit<AuditLogRow, "id" | "createdAt">): Promise<void>;
  listAudit(orgId: string, limit?: number): Promise<AuditLogRow[]>;

  // Datasets
  listDatasets(orgId: string): Promise<DatasetSummary[]>;
  getDataset(orgId: string, id: string): Promise<{ meta: StoredDataset; events: LogEvent[] } | null>;
  createDataset(meta: Omit<StoredDataset, "createdAt">, events: LogEvent[]): Promise<void>;
  deleteDataset(orgId: string, id: string): Promise<boolean>;
  purgeExpiredDatasets(orgId?: string): Promise<{ deletedIds: string[] }>;

  // Incident Workflow
  getWorkflow(orgId: string, datasetId: string): Promise<Record<string, WorkflowRow>>;
  upsertWorkflow(orgId: string, datasetId: string, incidentId: string, row: Omit<WorkflowRow, "updatedAt">): Promise<WorkflowRow>;
  deleteDemoWorkflowAndFeedback(orgId: string): Promise<void>;

  // Feedback
  addFeedback(entry: Omit<FeedbackRow, "id" | "createdAt">): Promise<void>;
  listFeedback(orgId: string, datasetId?: string): Promise<FeedbackRow[]>;

  // Analysis runs
  recordAnalysisRun(orgId: string, run: { id: string; datasetId: string; configHash: string; summary: object }): Promise<void>;
  getAnalysisRun(orgId: string, id: string): Promise<{ id: string; orgId: string; datasetId: string; createdAt: string; configHash: string; summary: unknown } | null>;
  listAnalysisRuns(orgId: string, datasetId?: string): Promise<{ id: string; orgId: string; datasetId: string; createdAt: string; configHash: string; summary: unknown }[]>;

  // Evaluations
  saveEvaluation(orgId: string, configHash: string, result: unknown): Promise<void>;
  getLatestEvaluation(orgId: string, configHash: string): Promise<unknown | null>;

  // Background Jobs
  createJob(job: Omit<JobRecord, "createdAt" | "updatedAt">): Promise<JobRecord>;
  updateJob(orgId: string, id: string, patch: Partial<Pick<JobRecord, "status" | "progress" | "message" | "result" | "error">>): Promise<JobRecord | null>;
  getJob(orgId: string, id: string): Promise<JobRecord | null>;
  listJobs(orgId: string, limit?: number): Promise<JobRecord[]>;

  // Distributed rate limiting
  consumeRateLimit(key: string, limit: number, windowMs: number): Promise<{ allowed: boolean; limit: number; remaining: number; retryAfterSec: number }>;
}
