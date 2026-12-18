import { boolean, index, integer, jsonb, pgTable, primaryKey, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

export const organizations = pgTable("organizations", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  retentionDays: integer("retention_days").notNull().default(30),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("organizations_slug_uidx").on(t.slug)]);

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  name: text("name").notNull(),
  role: text("role").notNull().default("viewer"), // admin | sre | analyst | viewer
  passwordHash: text("password_hash"),
  oidcSub: text("oidc_sub"),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("users_email_uidx").on(t.email),
  index("users_org_idx").on(t.orgId),
]);

export const sessions = pgTable("sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  role: text("role").notNull(),
  tokenHash: text("token_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  ip: text("ip"),
  userAgent: text("user_agent"),
}, (t) => [
  uniqueIndex("sessions_token_hash_uidx").on(t.tokenHash),
  index("sessions_user_idx").on(t.userId),
  index("sessions_expires_idx").on(t.expiresAt),
]);

/** Metadata for user-uploaded datasets (demo scenarios are generated deterministically and not stored). */
export const datasets = pgTable("datasets", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().default("org-default"),
  name: text("name").notNull(),
  eventCount: integer("event_count").notNull().default(0),
  report: jsonb("report").notNull(),
  summary: jsonb("summary").notNull(),
  retentionDays: integer("retention_days").notNull().default(30),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
}, (t) => [
  index("datasets_org_created_idx").on(t.orgId, t.createdAt),
  index("datasets_expires_idx").on(t.expiresAt),
]);

/** Normalised (already redacted) events of uploaded datasets, chunked for bounded row size. */
export const datasetChunks = pgTable(
  "dataset_chunks",
  {
    datasetId: text("dataset_id").notNull().references(() => datasets.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
    events: jsonb("events").notNull(),
  },
  (t) => [primaryKey({ columns: [t.datasetId, t.idx] })],
);

export const appSettings = pgTable("app_settings", {
  id: text("id").primaryKey(), // orgId
  orgId: text("org_id").notNull().default("org-default"),
  config: jsonb("config").notNull(),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const configAudit = pgTable("config_audit", {
  id: serial("id").primaryKey(),
  orgId: text("org_id").notNull().default("org-default"),
  actorId: text("actor_id"),
  actorEmail: text("actor_email"),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  changes: jsonb("changes").notNull(),
}, (t) => [index("config_audit_org_idx").on(t.orgId, t.changedAt)]);

export const auditLog = pgTable("audit_log", {
  id: serial("id").primaryKey(),
  orgId: text("org_id").notNull().default("org-default"),
  actorId: text("actor_id"),
  actorEmail: text("actor_email"),
  actorRole: text("actor_role"),
  action: text("action").notNull(),
  resourceType: text("resource_type").notNull(),
  resourceId: text("resource_id"),
  status: text("status").notNull().default("success"),
  ip: text("ip"),
  details: jsonb("details").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("audit_log_org_created_idx").on(t.orgId, t.createdAt),
  index("audit_log_action_idx").on(t.action),
]);

/** Tenant-scoped incident workflow state & recommendation approvals. */
export const incidentWorkflow = pgTable(
  "incident_workflow",
  {
    orgId: text("org_id").notNull().default("org-default"),
    datasetId: text("dataset_id").notNull(),
    incidentId: text("incident_id").notNull(),
    status: text("status").notNull().default("auto"),
    owner: text("owner"),
    notes: jsonb("notes").notNull().default([]),
    reviewedRecs: jsonb("reviewed_recs").notNull().default([]),
    approvals: jsonb("approvals").notNull().default({}),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.datasetId, t.incidentId] })],
);

export const feedback = pgTable("feedback", {
  id: serial("id").primaryKey(),
  orgId: text("org_id").notNull().default("org-default"),
  datasetId: text("dataset_id").notNull(),
  targetType: text("target_type").notNull(),
  targetId: text("target_id").notNull(),
  label: text("label").notNull(),
  comment: text("comment"),
  actorId: text("actor_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("feedback_org_ds_idx").on(t.orgId, t.datasetId)]);

export const evaluationResults = pgTable("evaluation_results", {
  id: serial("id").primaryKey(),
  orgId: text("org_id").notNull().default("org-default"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  configHash: text("config_hash").notNull(),
  result: jsonb("result").notNull(),
}, (t) => [index("eval_org_hash_idx").on(t.orgId, t.configHash)]);

export const analysisRuns = pgTable("analysis_runs", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().default("org-default"),
  datasetId: text("dataset_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  configHash: text("config_hash").notNull(),
  summary: jsonb("summary").notNull(),
}, (t) => [index("runs_org_ds_idx").on(t.orgId, t.datasetId)]);

export const backgroundJobs = pgTable("background_jobs", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().default("org-default"),
  kind: text("kind").notNull(),
  status: text("status").notNull().default("queued"), // queued | running | completed | failed | cancelled
  progress: integer("progress").notNull().default(0),
  message: text("message").notNull().default(""),
  result: jsonb("result"),
  error: text("error"),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("jobs_org_status_idx").on(t.orgId, t.status)]);

export const rateLimits = pgTable("rate_limits", {
  key: text("key").primaryKey(),
  count: integer("count").notNull().default(0),
  resetAt: timestamp("reset_at", { withTimezone: true }).notNull(),
}, (t) => [index("rate_limits_reset_idx").on(t.resetAt)]);
