# Telemetry and monitoring

- Apply `drizzle/0001_telemetry_ingress.sql` and `drizzle/0002_monitor.sql` after the initial schema, with the database migration role.
- Set `LOGPULSE_STORAGE_MODE=postgres` and `LOGPULSE_TELEMETRY_ENABLED=true` only on an isolated, authenticated test deployment. The feature defaults off and never writes to local JSON storage.
- Over HTTPS, a tenant administrator sends `POST /api/v1/telemetry/credentials` with `{"service":"api","days":7}`, using normal session authentication and the required CSRF header for a cookie session. Capture the returned token once and put it in the shipper's secret manager. The database retains only its digest. To revoke, send `DELETE` to the same URL with `{"credentialId":"<id>"}`.
- The shipper sends `POST /api/v1/telemetry/ingest`, with `Authorization: Bearer <token>` and `Content-Type: application/json`. Send a UUID `batchId` and an `events` array of `{"timestamp":"2026-01-01T00:00:00Z","severity":"error","message":"Request failed"}`. Scope follows the credential, not payload fields. Do not send sensitive logs; redaction is best-effort. Optional fields include a 32-hex-character `traceId` and a `metrics` object with numeric engine fields such as `cpu_usage` and `response_time`.
- Preserve the batch ID across retries. A new batch returns 202 after commit; an identical normalized/redacted batch in the same tenant and service returns 200. Conflicting content with the same ID returns 409. A batch is capped at 200 events and 256 KiB, with a 60-batch-per-minute accepted-attempt cap per credential and a 1,000 pending-batch cap per tenant. Honor `Retry-After` on 429/503. Configure separate unauthenticated request limits and timeouts at the ingress proxy.
- For OpenTelemetry, use the full logs URL `/api/v1/logs` with OTLP/HTTP JSON, no compression, string bodies and Unix nanosecond timestamps. Set the same bearer header. The endpoint returns 200 and an empty JSON object on success. Binary protobuf, spans and standalone OTLP metrics are unsupported.
- For Pino or Winston, post one JSON object or an array to `/api/v1/telemetry/shipper`. Supply `time` in milliseconds or `timestamp` in UTC, `level` and `msg` or `message`. Both adapters derive retry IDs from the submitted payload.

## Running the worker

Set `DATABASE_URL`, `LOGPULSE_MONITOR_ORG` to the exact organization ID, `LOGPULSE_ALERT_URL` to a trusted HTTPS endpoint and `LOGPULSE_ALERT_SECRET` to an independent random secret of at least 32 characters. Loopback HTTP is allowed for testing. Start one or more replicas per organization with `npm run build:monitor && npm run monitor` or use `docker compose --profile monitor up --build`. Existing volumes need the migrations applied separately. Stop the monitor separately when disabling intake.

The worker polls every second while idle. Each new batch updates a per-service checkpoint and reruns the five stages over a rolling event-time sample of up to 6,000 records. The default baseline needs 90 minutes of representative traffic. High-volume windows are sampled, so counts are approximate. Events older than the rolling horizon are excluded. The service scope limits cross-service correlation. Authenticated users can inspect the latest analyses, queue counts and incident delivery status at `GET /api/v1/telemetry/incidents`.

The worker coalesces overlapping active incidents per service and sends a signed JSON POST for each new incident. Verify the hex HMAC-SHA256 in `X-LogPulse-Signature` over `X-LogPulse-Timestamp`, a literal dot and the raw body. Reject stale timestamps and deduplicate on `Idempotency-Key` before returning 2xx. Delivery is at least once. A crash after the recipient accepts an alert can repeat it. After eight failed attempts the row enters `dead`. Inspect the underlying cause before resetting the scoped row's status to `queued`, attempts to zero and `due_at` to now.

Processed receipts retain their digest until expiry. The worker clears batch bodies on success and sweeps expired data every minute for its configured organization. Monitor cleanup capacity. The existing `scripts/purge-telemetry.mjs` only sweeps batch rows.

## Integration check

On an isolated migrated PostgreSQL database, set `LOGPULSE_TELEMETRY_TEST_DATABASE_URL`, run `npm run build && npm run build:monitor`, then `node scripts/test-monitor.mjs`. It starts a production server, sends OTLP requests, fails an initial webhook, kills the worker and checks recovery with two replicas.
