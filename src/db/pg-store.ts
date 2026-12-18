import { and, desc, eq, lte, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import type { AnalysisConfig, DatasetSummary, IngestionReport, LogEvent } from "@/lib/engine/types";
import * as schema from "./schema";
import {
  analysisRuns, appSettings, auditLog, backgroundJobs, configAudit, datasetChunks,
  datasets, evaluationResults, feedback, incidentWorkflow, organizations, rateLimits, sessions, users,
} from "./schema";
import type {
  AuditLogRow, ConfigAuditRow, FeedbackRow, JobRecord, OrganizationRecord, PersistenceStore,
  SessionRecord, StoredDataset, UserRecord, UserRole, WorkflowRow,
} from "./store";

export class PostgresStore implements PersistenceStore {
  readonly mode = "postgres" as const;

  constructor(private pool: Pool, private db: NodePgDatabase<typeof schema>) {}

  async healthCheck() {
    try {
      await this.pool.query("SELECT 1");
      return { ok: true, mode: "postgres" as const };
    } catch (e) {
      return { ok: false, mode: "postgres" as const, detail: (e as Error).message };
    }
  }

  async listOrganizations(): Promise<OrganizationRecord[]> {
    const rows = await this.db.select().from(organizations).orderBy(organizations.createdAt);
    return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  }

  async getOrganization(id: string): Promise<OrganizationRecord | null> {
    const rows = await this.db.select().from(organizations).where(eq(organizations.id, id)).limit(1);
    return rows[0] ? { ...rows[0], createdAt: rows[0].createdAt.toISOString() } : null;
  }

  async upsertOrganization(org: Omit<OrganizationRecord, "createdAt">): Promise<OrganizationRecord> {
    await this.db
      .insert(organizations)
      .values(org)
      .onConflictDoUpdate({ target: organizations.id, set: { name: org.name, slug: org.slug, retentionDays: org.retentionDays } });
    return (await this.getOrganization(org.id))!;
  }

  async listUsers(orgId?: string): Promise<UserRecord[]> {
    const rows = orgId
      ? await this.db.select().from(users).where(eq(users.orgId, orgId)).orderBy(users.createdAt)
      : await this.db.select().from(users).orderBy(users.createdAt);
    return rows.map((r) => ({ ...r, role: r.role as UserRole, createdAt: r.createdAt.toISOString() }));
  }

  async getUserById(id: string): Promise<UserRecord | null> {
    const rows = await this.db.select().from(users).where(eq(users.id, id)).limit(1);
    return rows[0] ? { ...rows[0], role: rows[0].role as UserRole, createdAt: rows[0].createdAt.toISOString() } : null;
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const rows = await this.db.select().from(users).where(eq(users.email, email.toLowerCase())).limit(1);
    return rows[0] ? { ...rows[0], role: rows[0].role as UserRole, createdAt: rows[0].createdAt.toISOString() } : null;
  }

  async getUserByOidcSub(sub: string): Promise<UserRecord | null> {
    const rows = await this.db.select().from(users).where(eq(users.oidcSub, sub)).limit(1);
    return rows[0] ? { ...rows[0], role: rows[0].role as UserRole, createdAt: rows[0].createdAt.toISOString() } : null;
  }

  async upsertUser(user: Omit<UserRecord, "createdAt">): Promise<UserRecord> {
    const email = user.email.toLowerCase();
    await this.db
      .insert(users)
      .values({ ...user, email })
      .onConflictDoUpdate({
        target: users.id,
        set: { orgId: user.orgId, email, name: user.name, role: user.role, passwordHash: user.passwordHash, oidcSub: user.oidcSub, active: user.active },
      });
    return (await this.getUserById(user.id))!;
  }

  async updateUserRole(userId: string, orgId: string, role: UserRole, active?: boolean): Promise<UserRecord | null> {
    const set: Partial<typeof users.$inferInsert> = { role };
    if (active !== undefined) set.active = active;
    const res = await this.db.update(users).set(set).where(and(eq(users.id, userId), eq(users.orgId, orgId))).returning();
    return res[0] ? { ...res[0], role: res[0].role as UserRole, createdAt: res[0].createdAt.toISOString() } : null;
  }

  async createSession(session: Omit<SessionRecord, "createdAt" | "lastSeenAt">): Promise<SessionRecord> {
    const res = await this.db
      .insert(sessions)
      .values({ ...session, expiresAt: new Date(session.expiresAt) })
      .returning();
    const r = res[0];
    return {
      ...r,
      role: r.role as UserRole,
      expiresAt: r.expiresAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
      lastSeenAt: r.lastSeenAt.toISOString(),
    };
  }

  async getSessionByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
    const rows = await this.db.select().from(sessions).where(eq(sessions.tokenHash, tokenHash)).limit(1);
    const r = rows[0];
    if (!r) return null;
    return {
      ...r,
      role: r.role as UserRole,
      expiresAt: r.expiresAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
      lastSeenAt: r.lastSeenAt.toISOString(),
    };
  }

  async touchSession(id: string): Promise<void> {
    await this.db.update(sessions).set({ lastSeenAt: new Date() }).where(eq(sessions.id, id));
  }

  async deleteSession(id: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.id, id));
  }

  async deleteExpiredSessions(): Promise<number> {
    const res = await this.db.delete(sessions).where(lte(sessions.expiresAt, new Date())).returning({ id: sessions.id });
    return res.length;
  }

  async getSettings(orgId: string): Promise<AnalysisConfig | null> {
    const rows = await this.db.select().from(appSettings).where(eq(appSettings.id, orgId)).limit(1);
    return rows[0] ? (rows[0].config as AnalysisConfig) : null;
  }

  async saveSettings(orgId: string, config: AnalysisConfig, actor: { id?: string | null; email?: string | null }, changes: unknown): Promise<void> {
    await this.db
      .insert(appSettings)
      .values({ id: orgId, orgId, config, updatedBy: actor.id ?? null, updatedAt: new Date() })
      .onConflictDoUpdate({ target: appSettings.id, set: { config, updatedBy: actor.id ?? null, updatedAt: new Date() } });
    await this.db.insert(configAudit).values({
      orgId,
      actorId: actor.id ?? null,
      actorEmail: actor.email ?? null,
      changes: changes as object,
    });
  }

  async listConfigAudit(orgId: string, limit = 20): Promise<ConfigAuditRow[]> {
    const rows = await this.db.select().from(configAudit).where(eq(configAudit.orgId, orgId)).orderBy(desc(configAudit.id)).limit(limit);
    return rows.map((r) => ({ ...r, changedAt: r.changedAt.toISOString() }));
  }

  async appendAudit(entry: Omit<AuditLogRow, "id" | "createdAt">): Promise<void> {
    await this.db.insert(auditLog).values(entry);
  }

  async listAudit(orgId: string, limit = 100): Promise<AuditLogRow[]> {
    const rows = await this.db.select().from(auditLog).where(eq(auditLog.orgId, orgId)).orderBy(desc(auditLog.id)).limit(limit);
    return rows.map((r) => ({ ...r, details: (r.details ?? {}) as Record<string, unknown>, createdAt: r.createdAt.toISOString() }));
  }

  async listDatasets(orgId: string): Promise<DatasetSummary[]> {
    const rows = await this.db.select().from(datasets).where(eq(datasets.orgId, orgId)).orderBy(desc(datasets.createdAt));
    return rows.map((r) => ({ ...(r.summary as DatasetSummary), createdAt: r.createdAt.toISOString() }));
  }

  async getDataset(orgId: string, id: string): Promise<{ meta: StoredDataset; events: LogEvent[] } | null> {
    const rows = await this.db.select().from(datasets).where(and(eq(datasets.id, id), eq(datasets.orgId, orgId))).limit(1);
    const r = rows[0];
    if (!r) return null;
    const chunks = await this.db.select().from(datasetChunks).where(eq(datasetChunks.datasetId, id)).orderBy(datasetChunks.idx);
    const events = chunks.flatMap((c) => c.events as LogEvent[]);
    return {
      meta: {
        id: r.id,
        orgId: r.orgId,
        name: r.name,
        eventCount: r.eventCount,
        report: r.report as IngestionReport,
        summary: r.summary as DatasetSummary,
        retentionDays: r.retentionDays,
        createdBy: r.createdBy,
        createdAt: r.createdAt.toISOString(),
        expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
      },
      events,
    };
  }

  async createDataset(meta: Omit<StoredDataset, "createdAt">, events: LogEvent[]): Promise<void> {
    await this.db.insert(datasets).values({
      id: meta.id,
      orgId: meta.orgId,
      name: meta.name,
      eventCount: meta.eventCount,
      report: meta.report,
      summary: meta.summary,
      retentionDays: meta.retentionDays,
      createdBy: meta.createdBy,
      expiresAt: meta.expiresAt ? new Date(meta.expiresAt) : null,
    });
    for (let i = 0; i < events.length; i += 2000) {
      await this.db.insert(datasetChunks).values({ datasetId: meta.id, idx: i / 2000, events: events.slice(i, i + 2000) });
    }
  }

  async deleteDataset(orgId: string, id: string): Promise<boolean> {
    const existing = await this.db.select({ id: datasets.id }).from(datasets).where(and(eq(datasets.id, id), eq(datasets.orgId, orgId))).limit(1);
    if (!existing.length) return false;
    await this.db.delete(datasetChunks).where(eq(datasetChunks.datasetId, id));
    await this.db.delete(incidentWorkflow).where(and(eq(incidentWorkflow.orgId, orgId), eq(incidentWorkflow.datasetId, id)));
    await this.db.delete(feedback).where(and(eq(feedback.orgId, orgId), eq(feedback.datasetId, id)));
    const r = await this.db.delete(datasets).where(and(eq(datasets.id, id), eq(datasets.orgId, orgId))).returning({ id: datasets.id });
    return r.length > 0;
  }

  async purgeExpiredDatasets(orgId?: string): Promise<{ deletedIds: string[] }> {
    const cond = orgId
      ? and(eq(datasets.orgId, orgId), lte(datasets.expiresAt, new Date()))
      : lte(datasets.expiresAt, new Date());
    const rows = await this.db.select({ id: datasets.id, orgId: datasets.orgId }).from(datasets).where(cond);
    const deletedIds: string[] = [];
    for (const r of rows) {
      if (await this.deleteDataset(r.orgId, r.id)) deletedIds.push(r.id);
    }
    return { deletedIds };
  }

  async getWorkflow(orgId: string, datasetId: string): Promise<Record<string, WorkflowRow>> {
    const rows = await this.db.select().from(incidentWorkflow).where(and(eq(incidentWorkflow.orgId, orgId), eq(incidentWorkflow.datasetId, datasetId)));
    return Object.fromEntries(
      rows.map((r) => [
        r.incidentId,
        {
          status: r.status,
          owner: r.owner,
          notes: (r.notes ?? []) as WorkflowRow["notes"],
          reviewedRecs: (r.reviewedRecs ?? []) as string[],
          approvals: (r.approvals ?? {}) as WorkflowRow["approvals"],
          updatedBy: r.updatedBy,
          updatedAt: r.updatedAt.toISOString(),
        },
      ]),
    );
  }

  async upsertWorkflow(orgId: string, datasetId: string, incidentId: string, row: Omit<WorkflowRow, "updatedAt">): Promise<WorkflowRow> {
    const now = new Date();
    const values = {
      orgId,
      datasetId,
      incidentId,
      status: row.status,
      owner: row.owner,
      notes: row.notes,
      reviewedRecs: row.reviewedRecs,
      approvals: row.approvals,
      updatedBy: row.updatedBy ?? null,
      updatedAt: now,
    };
    await this.db
      .insert(incidentWorkflow)
      .values(values)
      .onConflictDoUpdate({ target: [incidentWorkflow.orgId, incidentWorkflow.datasetId, incidentWorkflow.incidentId], set: values });
    return { ...row, updatedAt: now.toISOString() };
  }

  async deleteDemoWorkflowAndFeedback(orgId: string): Promise<void> {
    await this.db.delete(incidentWorkflow).where(and(eq(incidentWorkflow.orgId, orgId), sql`${incidentWorkflow.datasetId} like 'demo-%'`));
    await this.db.delete(feedback).where(and(eq(feedback.orgId, orgId), sql`${feedback.datasetId} like 'demo-%'`));
  }

  async addFeedback(entry: Omit<FeedbackRow, "id" | "createdAt">): Promise<void> {
    await this.db.insert(feedback).values({
      orgId: entry.orgId,
      datasetId: entry.datasetId,
      targetType: entry.targetType,
      targetId: entry.targetId,
      label: entry.label,
      comment: entry.comment,
      actorId: entry.actorId,
    });
  }

  async listFeedback(orgId: string, datasetId?: string): Promise<FeedbackRow[]> {
    const cond = datasetId ? and(eq(feedback.orgId, orgId), eq(feedback.datasetId, datasetId)) : eq(feedback.orgId, orgId);
    const rows = await this.db.select().from(feedback).where(cond).orderBy(desc(feedback.id)).limit(200);
    return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  }

  async recordAnalysisRun(orgId: string, run: { id: string; datasetId: string; configHash: string; summary: object }): Promise<void> {
    await this.db.insert(analysisRuns).values({ id: run.id, orgId, datasetId: run.datasetId, configHash: run.configHash, summary: run.summary }).onConflictDoNothing();
  }

  async getAnalysisRun(orgId: string, id: string) {
    const rows = await this.db.select().from(analysisRuns).where(and(eq(analysisRuns.id, id), eq(analysisRuns.orgId, orgId))).limit(1);
    const r = rows[0];
    return r ? { ...r, createdAt: r.createdAt.toISOString() } : null;
  }

  async listAnalysisRuns(orgId: string, datasetId?: string) {
    const cond = datasetId ? and(eq(analysisRuns.orgId, orgId), eq(analysisRuns.datasetId, datasetId)) : eq(analysisRuns.orgId, orgId);
    const rows = await this.db.select().from(analysisRuns).where(cond).orderBy(desc(analysisRuns.createdAt)).limit(30);
    return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
  }

  async saveEvaluation(orgId: string, configHash: string, result: unknown): Promise<void> {
    await this.db.insert(evaluationResults).values({ orgId, configHash, result: result as object });
  }

  async getLatestEvaluation(orgId: string, configHash: string): Promise<unknown | null> {
    const rows = await this.db
      .select()
      .from(evaluationResults)
      .where(and(eq(evaluationResults.orgId, orgId), eq(evaluationResults.configHash, configHash)))
      .orderBy(desc(evaluationResults.id))
      .limit(1);
    return rows[0]?.result ?? null;
  }

  async createJob(job: Omit<JobRecord, "createdAt" | "updatedAt">): Promise<JobRecord> {
    const rows = await this.db
      .insert(backgroundJobs)
      .values({ ...job, result: job.result as object | undefined })
      .returning();
    const r = rows[0];
    return {
      ...r,
      status: r.status as JobRecord["status"],
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  async updateJob(orgId: string, id: string, patch: Partial<Pick<JobRecord, "status" | "progress" | "message" | "result" | "error">>): Promise<JobRecord | null> {
    const rows = await this.db
      .update(backgroundJobs)
      .set({ ...patch, result: patch.result as object | undefined, updatedAt: new Date() })
      .where(and(eq(backgroundJobs.id, id), eq(backgroundJobs.orgId, orgId)))
      .returning();
    const r = rows[0];
    return r ? { ...r, status: r.status as JobRecord["status"], createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() } : null;
  }

  async getJob(orgId: string, id: string): Promise<JobRecord | null> {
    const rows = await this.db.select().from(backgroundJobs).where(and(eq(backgroundJobs.id, id), eq(backgroundJobs.orgId, orgId))).limit(1);
    const r = rows[0];
    return r ? { ...r, status: r.status as JobRecord["status"], createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() } : null;
  }

  async listJobs(orgId: string, limit = 30): Promise<JobRecord[]> {
    const rows = await this.db.select().from(backgroundJobs).where(eq(backgroundJobs.orgId, orgId)).orderBy(desc(backgroundJobs.createdAt)).limit(limit);
    return rows.map((r) => ({ ...r, status: r.status as JobRecord["status"], createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() }));
  }

  async consumeRateLimit(key: string, limit: number, windowMs: number) {
    const nextReset = new Date(Date.now() + windowMs);
    const res = await this.pool.query<{ count: number; reset_at: Date }>(
      `INSERT INTO rate_limits (key, count, reset_at)
       VALUES ($1, 1, $2)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate_limits.reset_at <= now() THEN 1 ELSE rate_limits.count + 1 END,
         reset_at = CASE WHEN rate_limits.reset_at <= now() THEN $2 ELSE rate_limits.reset_at END
       RETURNING count, reset_at`,
      [key, nextReset],
    );
    const row = res.rows[0];
    const count = Number(row?.count ?? 1);
    const resetMs = row?.reset_at ? new Date(row.reset_at).getTime() : nextReset.getTime();
    if (Math.random() < 0.01) {
      this.db.delete(rateLimits).where(lte(rateLimits.resetAt, new Date())).catch(() => {});
    }
    return {
      allowed: count <= limit,
      limit,
      remaining: Math.max(0, limit - count),
      retryAfterSec: Math.max(1, Math.ceil((resetMs - Date.now()) / 1000)),
    };
  }
}
