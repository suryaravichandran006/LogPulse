# LogPulse AI API Reference

All `/api/v1/*` endpoints (except `GET /api/health`, `GET /api/v1/health`, `GET /api/v1/auth/providers`, `POST /api/v1/auth/login`, `POST /api/v1/auth/demo-login`, and `GET /api/v1/auth/oidc/*`) require authentication via either `Authorization: Bearer <token>` or signed session cookie (`lp_session`).

Cookie-authenticated mutating requests (`POST`, `PATCH`, `DELETE`) additionally enforce same-origin checks and double-submit `X-CSRF-Token` matching the `lp_csrf` cookie.

## Health & Operational Telemetry

- `GET /api/health` — Public database readiness probe (`{ ok, service, storageMode, detail, timestamp }`).
- `GET /api/v1/health` — Public API health probe (`{ ok, service, storageMode, version, authMode, timestamp }`).
- `GET /api/v1/metrics` — Operational HTTP counters and latency histograms (`admin`, `sre`).

## Authentication, Users & Governance

- `GET /api/v1/auth/providers` — Reports `{ authMode, demoAuthEnabled, oidcEnabled, seededAccounts }`.
- `POST /api/v1/auth/login` — Email/password login; sets `HttpOnly` `lp_session` and `lp_csrf` cookies and returns bearer token.
- `POST /api/v1/auth/demo-login` — Development/demo role login (unconditionally returns `403` when `NODE_ENV=production`).
- `POST /api/v1/auth/logout` — Revokes active session and clears auth cookies.
- `GET /api/v1/auth/me` — Returns current user, organization, and effective role.
- `GET /api/v1/auth/oidc/start` — Initiates PKCE + state + nonce OIDC authorization code redirect.
- `GET /api/v1/auth/oidc/callback` — Verifies RS/ES ID token signature & JWKS via `jose` (`iss`, `aud`, `exp`, timing-safe `nonce`, `email_verified: true`). Rejects automatic email linking (`409 Conflict`) if an unlinked local account shares the email.
- `GET /api/v1/auth/users` — List organization users (`admin`).
- `PATCH /api/v1/auth/users/:userId` — Update organization user role or active flag (`admin`).
- `GET /api/v1/audit` — Redacted organization audit log (`admin`, `sre`).
- `POST /api/v1/retention/purge` — Deletes expired datasets based on retention window (`admin`).

## Datasets, Analysis & Replay

- `GET /api/v1/datasets` — List datasets scoped to the caller's organization (`viewer+`).
- `POST /api/v1/datasets` — Ingest log payload or multipart file upload (redacts secrets and captures rejected sample lines, `analyst+`).
- `GET /api/v1/datasets/:id` — Fetch dataset metadata, report, and template summary (`viewer+`).
- `DELETE /api/v1/datasets/:id` — Delete uploaded dataset in caller's organization (`sre+`).
- `GET /api/v1/analysis` / `POST /api/v1/analysis/runs` — Execute or retrieve 5-agent analysis at `asOf` and `horizon` (`viewer+` for GET, `analyst+` for POST).
- `GET /api/v1/analysis/runs` / `GET /api/v1/analysis/runs/:runId` — List or inspect stored analysis runs (`viewer+`).
- `GET /api/v1/replay/score` — Chronological replay scoring against scenario ground truth (`viewer+`).
- `GET /api/v1/logs` — Safe query search over redacted logs (`viewer+`).

## Domain Views, Workflow & Copilot

- `GET /api/v1/services`, `GET /api/v1/anomalies`, `GET /api/v1/incidents`, `GET /api/v1/predictions`, `GET /api/v1/recommendations`, `GET /api/v1/topology`, `GET /api/v1/agents`, `GET /api/v1/evidence` — Filtered causal engine views (`viewer+`).
- `PATCH /api/v1/incidents/:id` — Update workflow status, owner, note, or remediation approval (`analyst+`, `"auto"` restricted to `sre+`).
- `POST /api/v1/incidents/:id/simulate` — Advisory counterfactual remediation impact projection (`analyst+`, `"auto"` restricted to `sre+`).
- `POST /api/v1/advisor/query` — Grounded operational advisor Q&A with prompt-injection blocking (`viewer+`).
- `GET /api/v1/feedback` / `POST /api/v1/feedback` — Operator incident feedback labels (`viewer+` / `analyst+`).
- `GET /api/v1/export` — Redacted and CSV-formula-safe exports (`logs`, `anomalies`, `incidents`, `evaluation`; `viewer+`).

## Evaluation, Jobs & Settings

- `POST /api/v1/evaluation/runs` — Synchronously run synthetic + LogHub benchmark suite (`analyst+`).
- `GET /api/v1/evaluation/results` — Retrieve latest cached evaluation for caller's org + config (`viewer+`).
- `GET /api/v1/jobs`, `POST /api/v1/jobs/evaluation`, `GET /api/v1/jobs/:id`, `POST /api/v1/jobs/:id/cancel` — Tenant-isolated background job lifecycle (`viewer+` / `analyst+`).
- `GET /api/v1/settings`, `PATCH /api/v1/settings`, `POST /api/v1/settings/reset` — Strict schema-validated configuration management (`viewer+` / `admin` write).
- `POST /api/v1/demo/reset` — Clear local/org evaluation cache (non-demo uploads preserved unless purged; `sre+`).
