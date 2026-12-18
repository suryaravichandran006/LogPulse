import fs from "node:fs";
import path from "node:path";
import type { AnalysisConfig, DatasetSummary, LogEvent } from "@/lib/engine/types";
import type {
  AuditLogRow, ConfigAuditRow, FeedbackRow, JobRecord, OrganizationRecord, PersistenceStore,
  SessionRecord, StoredDataset, UserRecord, UserRole, WorkflowRow,
} from "./store";

interface LocalState {
  seq: number;
  organizations: OrganizationRecord[];
  users: UserRecord[];
  sessions: SessionRecord[];
  datasets: StoredDataset[];
  settings: Record<string, AnalysisConfig>;
  configAudit: ConfigAuditRow[];
  auditLog: AuditLogRow[];
  workflows: Record<string, WorkflowRow>; // key: orgId|datasetId|incidentId
  feedback: FeedbackRow[];
  evaluations: { id: number; orgId: string; configHash: string; result: unknown; createdAt: string }[];
  runs: { id: string; orgId: string; datasetId: string; configHash: string; summary: unknown; createdAt: string }[];
  jobs: JobRecord[];
}

function emptyState(): LocalState {
  return {
    seq: 1,
    organizations: [],
    users: [],
    sessions: [],
    datasets: [],
    settings: {},
    configAudit: [],
    auditLog: [],
    workflows: {},
    feedback: [],
    evaluations: [],
    runs: [],
    jobs: [],
  };
}

export class LocalJsonStore implements PersistenceStore {
  readonly mode = "local" as const;
  private dir: string;
  private stateFile: string;
  private chunksDir: string;
  private state: LocalState;
  private rateBuckets = new Map<string, { count: number; resetAt: number }>();

  constructor(dir?: string) {
    this.dir = path.resolve(dir ?? process.env.LOGPULSE_LOCAL_DATA_DIR ?? ".logpulse-data");
    this.stateFile = path.join(this.dir, "state.json");
    this.chunksDir = path.join(this.dir, "datasets");
    fs.mkdirSync(this.chunksDir, { recursive: true });
    this.state = this.load();
  }

  private load(): LocalState {
    try {
      if (fs.existsSync(this.stateFile)) {
        const raw = fs.readFileSync(this.stateFile, "utf8");
        const parsed = JSON.parse(raw) as Partial<LocalState>;
        return { ...emptyState(), ...parsed };
      }
    } catch {
      /* corrupt state falls back cleanly */
    }
    return emptyState();
  }

  private persist() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.stateFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state), "utf8");
    fs.renameSync(tmp, this.stateFile);
  }

  private nextId(): number {
    this.state.seq = (this.state.seq || 1) + 1;
    return this.state.seq;
  }

  async healthCheck() {
    return { ok: true, mode: "local" as const, detail: `local JSON store at ${this.dir}` };
  }

  async listOrganizations() {
    return [...this.state.organizations];
  }

  async getOrganization(id: string) {
    return this.state.organizations.find((o) => o.id === id) ?? null;
  }

  async upsertOrganization(org: Omit<OrganizationRecord, "createdAt">) {
    const idx = this.state.organizations.findIndex((o) => o.id === org.id);
    const rec: OrganizationRecord = {
      ...org,
      createdAt: idx >= 0 ? this.state.organizations[idx].createdAt : new Date().toISOString(),
    };
    if (idx >= 0) this.state.organizations[idx] = rec;
    else this.state.organizations.push(rec);
    this.persist();
    return rec;
  }

  async listUsers(orgId?: string) {
    return orgId ? this.state.users.filter((u) => u.orgId === orgId) : [...this.state.users];
  }

  async getUserById(id: string) {
    return this.state.users.find((u) => u.id === id) ?? null;
  }

  async getUserByEmail(email: string) {
    const lc = email.toLowerCase();
    return this.state.users.find((u) => u.email.toLowerCase() === lc) ?? null;
  }

  async getUserByOidcSub(sub: string) {
    return this.state.users.find((u) => u.oidcSub === sub) ?? null;
  }

  async upsertUser(user: Omit<UserRecord, "createdAt">) {
    const idx = this.state.users.findIndex((u) => u.id === user.id || u.email.toLowerCase() === user.email.toLowerCase());
    const rec: UserRecord = {
      ...user,
      email: user.email.toLowerCase(),
      createdAt: idx >= 0 ? this.state.users[idx].createdAt : new Date().toISOString(),
    };
    if (idx >= 0) this.state.users[idx] = rec;
    else this.state.users.push(rec);
    this.persist();
    return rec;
  }

  async updateUserRole(userId: string, orgId: string, role: UserRole, active?: boolean) {
    const u = this.state.users.find((x) => x.id === userId && x.orgId === orgId);
    if (!u) return null;
    u.role = role;
    if (active !== undefined) u.active = active;
    this.persist();
    return u;
  }

  async createSession(session: Omit<SessionRecord, "createdAt" | "lastSeenAt">) {
    const now = new Date().toISOString();
    const rec: SessionRecord = { ...session, createdAt: now, lastSeenAt: now };
    this.state.sessions.push(rec);
    if (this.state.sessions.length > 1000) {
      this.state.sessions = this.state.sessions.slice(-500);
    }
    this.persist();
    return rec;
  }

  async getSessionByTokenHash(tokenHash: string) {
    return this.state.sessions.find((s) => s.tokenHash === tokenHash) ?? null;
  }

  async touchSession(id: string) {
    const s = this.state.sessions.find((x) => x.id === id);
    if (s) {
      s.lastSeenAt = new Date().toISOString();
      this.persist();
    }
  }

  async deleteSession(id: string) {
    this.state.sessions = this.state.sessions.filter((s) => s.id !== id);
    this.persist();
  }

  async deleteExpiredSessions() {
    const now = Date.now();
    const before = this.state.sessions.length;
    this.state.sessions = this.state.sessions.filter((s) => Date.parse(s.expiresAt) > now);
    if (this.state.sessions.length !== before) this.persist();
    return before - this.state.sessions.length;
  }

  async getSettings(orgId: string) {
    return this.state.settings[orgId] ? JSON.parse(JSON.stringify(this.state.settings[orgId])) : null;
  }

  async saveSettings(orgId: string, config: AnalysisConfig, actor: { id?: string | null; email?: string | null }, changes: unknown) {
    this.state.settings[orgId] = JSON.parse(JSON.stringify(config));
    this.state.configAudit.unshift({
      id: this.nextId(),
      orgId,
      actorId: actor.id ?? null,
      actorEmail: actor.email ?? null,
      changedAt: new Date().toISOString(),
      changes,
    });
    this.state.configAudit = this.state.configAudit.slice(0, 200);
    this.persist();
  }

  async listConfigAudit(orgId: string, limit = 20) {
    return this.state.configAudit.filter((c) => c.orgId === orgId).slice(0, limit);
  }

  async appendAudit(entry: Omit<AuditLogRow, "id" | "createdAt">) {
    this.state.auditLog.unshift({
      ...entry,
      id: this.nextId(),
      createdAt: new Date().toISOString(),
    });
    if (this.state.auditLog.length > 2000) this.state.auditLog = this.state.auditLog.slice(0, 2000);
    this.persist();
  }

  async listAudit(orgId: string, limit = 100) {
    return this.state.auditLog.filter((a) => a.orgId === orgId).slice(0, limit);
  }

  async listDatasets(orgId: string): Promise<DatasetSummary[]> {
    return this.state.datasets
      .filter((d) => d.orgId === orgId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((d) => ({ ...d.summary, createdAt: d.createdAt }));
  }

  async getDataset(orgId: string, id: string) {
    const meta = this.state.datasets.find((d) => d.id === id && d.orgId === orgId);
    if (!meta) return null;
    const fp = path.join(this.chunksDir, `${id}.json`);
    const events: LogEvent[] = fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, "utf8")) : [];
    return { meta, events };
  }

  async createDataset(meta: Omit<StoredDataset, "createdAt">, events: LogEvent[]) {
    const rec: StoredDataset = { ...meta, createdAt: new Date().toISOString() };
    fs.mkdirSync(this.chunksDir, { recursive: true });
    const fp = path.join(this.chunksDir, `${meta.id}.json`);
    const tmp = `${fp}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(events), "utf8");
    fs.renameSync(tmp, fp);
    this.state.datasets.push(rec);
    this.persist();
  }

  async deleteDataset(orgId: string, id: string) {
    const idx = this.state.datasets.findIndex((d) => d.id === id && d.orgId === orgId);
    if (idx < 0) return false;
    this.state.datasets.splice(idx, 1);
    const prefix = `${orgId}|${id}|`;
    for (const k of Object.keys(this.state.workflows)) {
      if (k.startsWith(prefix)) delete this.state.workflows[k];
    }
    this.state.feedback = this.state.feedback.filter((f) => !(f.orgId === orgId && f.datasetId === id));
    const fp = path.join(this.chunksDir, `${id}.json`);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    this.persist();
    return true;
  }

  async purgeExpiredDatasets(orgId?: string) {
    const now = Date.now();
    const expired = this.state.datasets.filter((d) => (!orgId || d.orgId === orgId) && d.expiresAt && Date.parse(d.expiresAt) <= now);
    const deletedIds: string[] = [];
    for (const d of expired) {
      if (await this.deleteDataset(d.orgId, d.id)) deletedIds.push(d.id);
    }
    return { deletedIds };
  }

  async getWorkflow(orgId: string, datasetId: string) {
    const prefix = `${orgId}|${datasetId}|`;
    const out: Record<string, WorkflowRow> = {};
    for (const [k, v] of Object.entries(this.state.workflows)) {
      if (k.startsWith(prefix)) out[k.slice(prefix.length)] = v;
    }
    return out;
  }

  async upsertWorkflow(orgId: string, datasetId: string, incidentId: string, row: Omit<WorkflowRow, "updatedAt">) {
    const rec: WorkflowRow = { ...row, updatedAt: new Date().toISOString() };
    this.state.workflows[`${orgId}|${datasetId}|${incidentId}`] = rec;
    this.persist();
    return rec;
  }

  async deleteDemoWorkflowAndFeedback(orgId: string) {
    const prefix = `${orgId}|demo-`;
    for (const k of Object.keys(this.state.workflows)) {
      if (k.startsWith(prefix)) delete this.state.workflows[k];
    }
    this.state.feedback = this.state.feedback.filter((f) => !(f.orgId === orgId && f.datasetId.startsWith("demo-")));
    this.persist();
  }

  async addFeedback(entry: Omit<FeedbackRow, "id" | "createdAt">) {
    this.state.feedback.unshift({
      ...entry,
      id: this.nextId(),
      createdAt: new Date().toISOString(),
    });
    this.persist();
  }

  async listFeedback(orgId: string, datasetId?: string) {
    return this.state.feedback
      .filter((f) => f.orgId === orgId && (!datasetId || f.datasetId === datasetId))
      .slice(0, 200);
  }

  async recordAnalysisRun(orgId: string, run: { id: string; datasetId: string; configHash: string; summary: object }) {
    if (this.state.runs.some((r) => r.id === run.id)) return;
    this.state.runs.unshift({
      ...run,
      orgId,
      createdAt: new Date().toISOString(),
    });
    this.state.runs = this.state.runs.slice(0, 500);
    this.persist();
  }

  async getAnalysisRun(orgId: string, id: string) {
    return this.state.runs.find((r) => r.id === id && r.orgId === orgId) ?? null;
  }

  async listAnalysisRuns(orgId: string, datasetId?: string) {
    return this.state.runs.filter((r) => r.orgId === orgId && (!datasetId || r.datasetId === datasetId)).slice(0, 30);
  }

  async saveEvaluation(orgId: string, configHash: string, result: unknown) {
    this.state.evaluations.unshift({
      id: this.nextId(),
      orgId,
      configHash,
      result,
      createdAt: new Date().toISOString(),
    });
    this.state.evaluations = this.state.evaluations.slice(0, 50);
    this.persist();
  }

  async getLatestEvaluation(orgId: string, configHash: string) {
    return this.state.evaluations.find((e) => e.orgId === orgId && e.configHash === configHash)?.result ?? null;
  }

  async createJob(job: Omit<JobRecord, "createdAt" | "updatedAt">) {
    const now = new Date().toISOString();
    const rec: JobRecord = { ...job, createdAt: now, updatedAt: now };
    this.state.jobs.unshift(rec);
    this.state.jobs = this.state.jobs.slice(0, 200);
    this.persist();
    return rec;
  }

  async updateJob(orgId: string, id: string, patch: Partial<Pick<JobRecord, "status" | "progress" | "message" | "result" | "error">>) {
    const j = this.state.jobs.find((x) => x.id === id && x.orgId === orgId);
    if (!j) return null;
    Object.assign(j, patch, { updatedAt: new Date().toISOString() });
    this.persist();
    return j;
  }

  async getJob(orgId: string, id: string) {
    return this.state.jobs.find((x) => x.id === id && x.orgId === orgId) ?? null;
  }

  async listJobs(orgId: string, limit = 30) {
    return this.state.jobs.filter((x) => x.orgId === orgId).slice(0, limit);
  }

  async consumeRateLimit(key: string, limit: number, windowMs: number) {
    const now = Date.now();
    let b = this.rateBuckets.get(key);
    if (!b || now >= b.resetAt) {
      b = { count: 0, resetAt: now + windowMs };
      this.rateBuckets.set(key, b);
      if (this.rateBuckets.size > 10_000) {
        for (const [k, v] of this.rateBuckets) {
          if (now >= v.resetAt) this.rateBuckets.delete(k);
          if (this.rateBuckets.size <= 5_000) break;
        }
      }
    }
    b.count++;
    return {
      allowed: b.count <= limit,
      limit,
      remaining: Math.max(0, limit - b.count),
      retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
    };
  }
}
