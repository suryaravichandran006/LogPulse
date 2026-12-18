BEGIN;
ALTER TABLE telemetry_batches
  ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','done','dead')),
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS due_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS telemetry_due ON telemetry_batches(org_id,due_at,accepted_at) WHERE state='queued';
CREATE INDEX IF NOT EXISTS telemetry_stream_queue ON telemetry_batches(org_id,service,accepted_at,batch_id) WHERE state='queued';

CREATE TABLE IF NOT EXISTS telemetry_streams (
  org_id text REFERENCES organizations(id) ON DELETE CASCADE,
  service text,
  history jsonb NOT NULL,
  summary jsonb NOT NULL,
  watermark timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(org_id,service)
);

-- The incident itself is the outbox row. Retrying delivery never creates another incident.
CREATE TABLE IF NOT EXISTS telemetry_incidents (
  org_id text REFERENCES organizations(id) ON DELETE CASCADE,
  service text NOT NULL,
  id uuid NOT NULL,
  first_seen timestamptz NOT NULL,
  last_seen timestamptz NOT NULL,
  detail jsonb NOT NULL,
  payload jsonb NOT NULL,
  delivery text NOT NULL DEFAULT 'queued' CHECK (delivery IN ('queued','sent','dead')),
  attempts integer NOT NULL DEFAULT 0,
  due_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(org_id,id)
);
CREATE INDEX IF NOT EXISTS telemetry_episodes ON telemetry_incidents(org_id,service,last_seen);
CREATE INDEX IF NOT EXISTS telemetry_delivery ON telemetry_incidents(org_id,due_at) WHERE delivery='queued';
COMMIT;
