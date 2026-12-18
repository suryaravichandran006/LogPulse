-- Apply once after 0000_init.sql. This migration does not enable ingestion.
BEGIN;
CREATE TABLE IF NOT EXISTS telemetry_credentials (
  id uuid PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  service text NOT NULL,
  token_hash char(64) NOT NULL UNIQUE,
  created_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  quota_minute timestamptz,
  quota_count integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS telemetry_credentials_org_idx ON telemetry_credentials(org_id, expires_at);
CREATE TABLE IF NOT EXISTS telemetry_batches (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  service text NOT NULL,
  batch_id uuid NOT NULL,
  body_hash char(64) NOT NULL,
  events jsonb NOT NULL CHECK (jsonb_typeof(events) = 'array'),
  accepted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, service, batch_id)
);
CREATE INDEX IF NOT EXISTS telemetry_batches_expiry_idx ON telemetry_batches(expires_at);
COMMIT;
