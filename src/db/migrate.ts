import type { Pool } from "pg";

const MIGRATION_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS organizations (
    id text PRIMARY KEY,
    name text NOT NULL,
    slug text NOT NULL,
    retention_days integer NOT NULL DEFAULT 30,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS organizations_slug_uidx ON organizations (slug)`,
  `CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY,
    org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    email text NOT NULL,
    name text NOT NULL,
    role text NOT NULL DEFAULT 'viewer',
    password_hash text,
    oidc_sub text,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS users_email_uidx ON users (email)`,
  `CREATE INDEX IF NOT EXISTS users_org_idx ON users (org_id)`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    role text NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    ip text,
    user_agent text
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sessions_token_hash_uidx ON sessions (token_hash)`,
  `CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id)`,
  `CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions (expires_at)`,
  `CREATE TABLE IF NOT EXISTS datasets (
    id text PRIMARY KEY,
    org_id text NOT NULL DEFAULT 'org-default',
    name text NOT NULL,
    event_count integer NOT NULL DEFAULT 0,
    report jsonb NOT NULL,
    summary jsonb NOT NULL,
    retention_days integer NOT NULL DEFAULT 30,
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz
  )`,
  `ALTER TABLE datasets ADD COLUMN IF NOT EXISTS org_id text NOT NULL DEFAULT 'org-default'`,
  `ALTER TABLE datasets ADD COLUMN IF NOT EXISTS retention_days integer NOT NULL DEFAULT 30`,
  `ALTER TABLE datasets ADD COLUMN IF NOT EXISTS created_by text`,
  `ALTER TABLE datasets ADD COLUMN IF NOT EXISTS expires_at timestamptz`,
  `CREATE INDEX IF NOT EXISTS datasets_org_created_idx ON datasets (org_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS datasets_expires_idx ON datasets (expires_at)`,
  `CREATE TABLE IF NOT EXISTS dataset_chunks (
    dataset_id text NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
    idx integer NOT NULL,
    events jsonb NOT NULL,
    PRIMARY KEY (dataset_id, idx)
  )`,
  `CREATE TABLE IF NOT EXISTS app_settings (
    id text PRIMARY KEY,
    org_id text NOT NULL DEFAULT 'org-default',
    config jsonb NOT NULL,
    updated_by text,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS org_id text NOT NULL DEFAULT 'org-default'`,
  `ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS updated_by text`,
  `CREATE TABLE IF NOT EXISTS config_audit (
    id serial PRIMARY KEY,
    org_id text NOT NULL DEFAULT 'org-default',
    actor_id text,
    actor_email text,
    changed_at timestamptz NOT NULL DEFAULT now(),
    changes jsonb NOT NULL
  )`,
  `ALTER TABLE config_audit ADD COLUMN IF NOT EXISTS org_id text NOT NULL DEFAULT 'org-default'`,
  `ALTER TABLE config_audit ADD COLUMN IF NOT EXISTS actor_id text`,
  `ALTER TABLE config_audit ADD COLUMN IF NOT EXISTS actor_email text`,
  `CREATE INDEX IF NOT EXISTS config_audit_org_idx ON config_audit (org_id, changed_at)`,
  `CREATE TABLE IF NOT EXISTS audit_log (
    id serial PRIMARY KEY,
    org_id text NOT NULL DEFAULT 'org-default',
    actor_id text,
    actor_email text,
    actor_role text,
    action text NOT NULL,
    resource_type text NOT NULL,
    resource_id text,
    status text NOT NULL DEFAULT 'success',
    ip text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS audit_log_org_created_idx ON audit_log (org_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS audit_log_action_idx ON audit_log (action)`,
  `CREATE TABLE IF NOT EXISTS incident_workflow (
    org_id text NOT NULL DEFAULT 'org-default',
    dataset_id text NOT NULL,
    incident_id text NOT NULL,
    status text NOT NULL DEFAULT 'auto',
    owner text,
    notes jsonb NOT NULL DEFAULT '[]'::jsonb,
    reviewed_recs jsonb NOT NULL DEFAULT '[]'::jsonb,
    approvals jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_by text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, dataset_id, incident_id)
  )`,
  `ALTER TABLE incident_workflow ADD COLUMN IF NOT EXISTS org_id text NOT NULL DEFAULT 'org-default'`,
  `ALTER TABLE incident_workflow ADD COLUMN IF NOT EXISTS approvals jsonb NOT NULL DEFAULT '{}'::jsonb`,
  `ALTER TABLE incident_workflow ADD COLUMN IF NOT EXISTS updated_by text`,
  `CREATE TABLE IF NOT EXISTS feedback (
    id serial PRIMARY KEY,
    org_id text NOT NULL DEFAULT 'org-default',
    dataset_id text NOT NULL,
    target_type text NOT NULL,
    target_id text NOT NULL,
    label text NOT NULL,
    comment text,
    actor_id text,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `ALTER TABLE feedback ADD COLUMN IF NOT EXISTS org_id text NOT NULL DEFAULT 'org-default'`,
  `ALTER TABLE feedback ADD COLUMN IF NOT EXISTS actor_id text`,
  `CREATE INDEX IF NOT EXISTS feedback_org_ds_idx ON feedback (org_id, dataset_id)`,
  `CREATE TABLE IF NOT EXISTS evaluation_results (
    id serial PRIMARY KEY,
    org_id text NOT NULL DEFAULT 'org-default',
    created_at timestamptz NOT NULL DEFAULT now(),
    config_hash text NOT NULL,
    result jsonb NOT NULL
  )`,
  `ALTER TABLE evaluation_results ADD COLUMN IF NOT EXISTS org_id text NOT NULL DEFAULT 'org-default'`,
  `CREATE INDEX IF NOT EXISTS eval_org_hash_idx ON evaluation_results (org_id, config_hash)`,
  `CREATE TABLE IF NOT EXISTS analysis_runs (
    id text PRIMARY KEY,
    org_id text NOT NULL DEFAULT 'org-default',
    dataset_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    config_hash text NOT NULL,
    summary jsonb NOT NULL
  )`,
  `ALTER TABLE analysis_runs ADD COLUMN IF NOT EXISTS org_id text NOT NULL DEFAULT 'org-default'`,
  `CREATE INDEX IF NOT EXISTS runs_org_ds_idx ON analysis_runs (org_id, dataset_id)`,
  `CREATE TABLE IF NOT EXISTS background_jobs (
    id text PRIMARY KEY,
    org_id text NOT NULL DEFAULT 'org-default',
    kind text NOT NULL,
    status text NOT NULL DEFAULT 'queued',
    progress integer NOT NULL DEFAULT 0,
    message text NOT NULL DEFAULT '',
    result jsonb,
    error text,
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS jobs_org_status_idx ON background_jobs (org_id, status)`,
  `CREATE TABLE IF NOT EXISTS rate_limits (
    key text PRIMARY KEY,
    count integer NOT NULL DEFAULT 0,
    reset_at timestamptz NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS rate_limits_reset_idx ON rate_limits (reset_at)`,
];

let migrated = false;

export async function ensurePostgresSchema(pool: Pool): Promise<void> {
  if (migrated) return;
  const client = await pool.connect();
  try {
    for (const stmt of MIGRATION_STATEMENTS) {
      await client.query(stmt);
    }
    migrated = true;
  } finally {
    client.release();
  }
}

export function resetMigrationFlag() {
  migrated = false;
}
