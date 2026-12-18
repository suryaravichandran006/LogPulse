# Production readiness

**Phase 1 on local main, based on `3a1f562` — release blocked.** [Monitoring](TELEMETRY_INGRESS.md) now correlates service checkpoints using shared traces. A Python SDK test sent 380 logs, 80 spans and a gauge over gzip protobuf. A signed loopback webhook identified both services and the database hypothesis. The separate recovery test passed after a 503, forced worker exit and restart. Tests used PGlite, which multiplexes clients over a single PostgreSQL engine. A transient SQLSTATE 26000 during multiplexed operation disappeared with one worker connection.

Four concurrent HTTP senders committed 24,000 events in 60 seconds across two tenants and two services per tenant, with 26.7 ms p95 response time per 100-event batch. Scoped backlog rejection passed. An embedded snapshot restored both checkpoints and a queued incident. Native PostgreSQL concurrency, logical restore, production throughput, browser automation, release image scanning and hosted CI remain unverified for these changes.

The HDFS evaluation excludes calibration labels crossing split boundaries. A separate supervised template and transition experiment assigned blocks chronologically and excluded one crossing event. The exploratory test partition had 893 blocks, 27 positives, zero true positives and 21 false positives. The sample contains only 1,994 distinct blocks in 2,000 events, providing very little sequence context. The experiment remains outside the alert path. The original hybrid detector missed all nine positive windows. Further evaluation needs dense block histories and an untouched holdout.

The findings below describe the earlier checkpoint at `5d77420`.

## First implementation checkpoint

**Release decision:** no-go for customer workloads. The core product still runs as a historical/file-driven analysis app. Structured live log ingress is an opt-in PostgreSQL acceptance surface, not a complete monitoring system. No production deployment, live alert destination, paid pilot or certification is claimed.

## Baseline audit

Audit base: `3640eb4`. Read and hashed all 100 tracked files (33,499 lines), inventoried source, data, tests, config and infrastructure, and traced the runtime/CI paths relevant to this checkpoint. This is not an independent manual line-by-line review or an OWASP conformance assessment.

| Area | Findings and next evidence |
| --- | --- |
| Ingest and processing | The previous ingest path builds datasets from files; query-time analysis still constructs a context from dataset events. The new ingest endpoint acknowledges durable append but no analysis worker consumes the rows. Next: transactional claim/lease/retry/dead-letter state and event-time watermarks, with crash replay and no duplicate incidents. Build OTLP, metrics and shipper adapters only against that contract. |
| Detection | The five-stage engine provides traceable historical evidence, not a verified continuous detector. See baseline comparison below. No model thresholds or benchmark fixtures were changed. |
| Workflow and delivery | Existing ownership, notes, status, feedback and human approvals remain. No Slack, Teams, PagerDuty, email, or webhook delivery was connected or demonstrated. Build a delivery outbox with tenant policy, suppression, bounded retries, and no destructive execution. |
| Security | Distributed limiter previously switched to per-process memory when its store errored; the new policy denies that operation with a sanitized service-unavailable response. Seeded demo identities no longer carry a fixed usable password. Proxy header trust still depends on an ingress that overwrites untrusted headers; verify this before exposure. PostgreSQL tenant scoping and redaction are tested for the new ingest slice, not proof of all paths or regulatory compliance. |
| Reliability | Separate liveness/readiness probes and operator-run bounded telemetry expiry are available. No validated HA, backup/restore, queue recovery, sustained ingestion throughput or resource envelope. Test these with a tenant-isolated staging environment before pilot entry. |
| CI and deploy | Previous run 50264868696 failed on unauthenticated GitHub Contents HTTP 403 before lint or tests. Core CI now does not require external data. The authentic job still verifies checksums and fails visibly if upstream files or assertions fail. CI definitions add checks for migrations, PostgreSQL telemetry, dependency, secret and image scanning. No managed production rollout or rollback exercise was performed. |
| Commercial | Do not advertise live detection or alert delivery. A real pilot needs written workload, retention, security and handoff scope; measure detection lead time, alerts per service-day and time to evidence against an agreed baseline. |

## Implementation map

- `src/app/api/v1/telemetry/`, `src/lib/server/telemetry.ts`, `drizzle/0001_telemetry_ingress.sql`: scoped revocable bearer credentials, schema-validated structured logs, redaction, transactional acceptance, per-credential quotas and duplicate receipts. Feature defaults off. `scripts/purge-telemetry.mjs` deletes only bounded batches of expired records per operator invocation. See [telemetry ingress guide](TELEMETRY_INGRESS.md).
- `src/lib/server/rate-limit.ts`, `src/lib/server/router.ts`: explicit local bounds, deny on trusted backend error, `429` for exhausted quota, `503` for unavailable limiter.
- `src/db/provider.ts`, `src/lib/server/auth.ts`: preserve demo quick sign-in when enabled, without a fixed password; block demo identities from authenticating with legacy stored passwords.
- `src/app/api/live` and `src/app/api/ready`: separate process and bounded-response storage probes. See [deployment](DEPLOYMENT.md). Existing health clients remain supported.
- `.github/workflows/ci.yml`, `scripts/fetch-loghub.mjs`, `scripts/provision-loghub.py`, and `data/loghub/manifest.json`: stable raw GitHub source URLs pinned at an upstream commit, original checksums intact, isolated authentic benchmark job. All seven artifact checksums matched in a fresh local acquisition.
- New and updated tests cover limiter policy, production/demo behavior, health probes, PostgreSQL telemetry, offline browser data provenance and strict authentic evidence. No new runtime dependency or frontend redesign.

## Measured benchmark baseline (no model change)

| Decision | TP | FP | FN | F1 | Mean lead |
| --- | ---: | ---: | ---: | ---: | ---: |
| Hybrid, alert on correlated incident risk ≥ 50 | 168 | 6 | 65 | 0.82555 | 30.7 min |
| Isolation Forest, alert on any raw anomalous service window | 186 | 6 | 47 | 0.87529 | 58.6 min |

Both warned before onset in 85.7% of incident scenarios. Hybrid produced zero false-positive windows in the benign scenario versus four for raw Isolation Forest. The benchmark compares different decision rules; this does not prove either is the better deployed alert policy. Match alert budgets and decision units on held-out scenario groups, then compare onset detection and service-day noise separately.

Authentic HDFS: 2,000 rows parsed; chronological split contains 38 training, 15 validation and 23 test windows. All four detectors missed all nine positive test windows (0 recall, no false-positive windows). Of 69 lines tied to annotated anomalous blocks, 68 were INFO. The current service/window features can lose block sequence structure; that is a hypothesis, not an ablation result. Evaluate block-grouped chronology with no block overlap and a fresh holdout. The separately calibrated horizon score (Brier 0.2851, ECE 0.2173, PR-AUC 0.6662) is not incident recall. Review horizon labels that straddle split boundaries before claiming future prediction quality.

## Activation and rollback

Keep `LOGPULSE_TELEMETRY_ENABLED` unset/false until an isolated staging rehearsal approves storage policy, worker behavior, traffic limits and authorized inputs. Apply migrations in order using a separate migration role. First rollback step is to disable ingress and stop new traffic, then roll back the application image using its prior digest. Do not automatically drop telemetry tables; preserve authorized rollback/recovery data according to retention policy. Verify database restore, credentials, and isolated data access under test before enabling any pilot.

## Verification for this checkpoint

- Lint, TypeScript and the production build passed.
- 79 offline, security and PostgreSQL-backed tests passed on a disposable PostgreSQL 16 instance; 3 authentic LogHub tests passed separately after all 7 dataset checksums matched. Eight Chromium E2E tests passed in two isolated groups without authentic fixtures, and the app identified all fallback rows as synthetic.
- Both migrations applied under `ON_ERROR_STOP`. Through the actual Docker HTTP API, an administrator issued a scoped credential, the endpoint committed one redacted batch (202), accepted an identical retry (200) without inserting another record, and rejected the revoked token (401). The default-disabled endpoint returned 404 in a separate deployment. Liveness, readiness and the PostgreSQL driver used by the maintenance script passed on the hardened image.
- npm runtime dependency audit returned no known findings at the time of the check. Gitleaks passed after narrowly marking seven verified historical synthetic fixtures or ordinary metric identifiers by immutable fingerprint. New findings still fail the gate.
- Trivy measured **1 critical and 37 high** findings in the original test image. The rebuilt local ARM64 image removed the unused runtime npm toolchain and now has **0 critical and 3 high** findings (BusyBox, its shell package, and ssl_client). Alpine upgrade did not remove those findings. Do not waive them; select a verified patched runner base, rebuild, and scan both target architectures before a release. GitHub Actions on this feature branch have not run.
