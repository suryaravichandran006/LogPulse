# LogPulse AI

**Predictive observability. Explainable incident intelligence. Human-controlled remediation.**

![Next.js](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs) ![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white) ![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white) ![ML](https://img.shields.io/badge/ML-Deterministic-2563EB)

LogPulse AI transforms multi-service logs and telemetry into anomaly signals, ranked root-cause hypotheses, failure-risk forecasts and evidence-linked remediation recommendations. Built for SRE and platform engineering workflows, it combines statistical learning, topology-aware correlation and an auditable five-agent analysis pipeline.

The core intelligence engine operates without external LLM credentials. Optional LLM integration enhances the operational advisor rather than replacing the statistical engine.

[Quick start](#quick-start) · [Architecture](#architecture) · [Benchmarks](#evaluation) · [Security](#security-and-governance) · [Deployment](#deployment)

## What LogPulse does

| Capability | Engineering approach |
| --- | --- |
| Anomaly detection | Robust statistics, load-normalized residuals, Isolation Forest and template novelty |
| Incident intelligence | Temporal correlation, trace co-occurrence and service topology |
| Predictive risk | SLO burn rates, calibrated probabilities and conformal forecast bands |
| Remediation | Evidence-linked playbooks, prerequisites, verification and rollback guidance |
| Operational advisor | Grounded Q&A with optional external LLM enhancement |
| Continuous monitoring | PostgreSQL-backed worker and configurable alert delivery |
| Historical replay | Causal analysis at a selected observation time |

## Architecture

```mermaid
flowchart TD
    Client["Dashboard / API clients"] --> Gateway["Next.js API gateway"]
    Gateway --> Guard["Authentication / RBAC / CSRF / rate limits"]
    Guard --> Ingest["Ingestion, redaction and template mining"]
    Ingest --> Features["Causal windowed feature store"]
    Features --> Detect["1. Log intelligence"]
    Detect --> Correlate["2. Correlation and root cause"]
    Correlate --> Predict["3. Predictive risk and forecasting"]
    Predict --> Remediate["4. Remediation planning"]
    Remediate --> Advisor["5. Operational advisor"]
    Advisor --> Operator["Evidence review and operator approval"]
    Guard --> Store[("PostgreSQL / local JSON")]
    Store --> Worker["Continuous monitoring worker"]
    Worker --> Alerts["Configured alert destination"]
```

### Intelligence pipeline

| Agent | Methods and outputs |
| --- | --- |
| Log intelligence | Median/MAD robust z-scores, OLS load normalization, deterministic 64-tree Isolation Forest, template novelty and benign-surge suppression |
| Correlation and root cause | Temporal proximity, trace co-occurrence, topology reachability and ranked hypotheses with evidence IDs |
| Predictive risk | Explainable 0–100 risk, SLO error-budget burn, Theil-Sen trends, conformal residual bands and logistic regression with disjoint Platt calibration |
| Remediation | Stage-specific mitigation plans, prerequisites, verification and rollback; no autonomous execution |
| Advisor | Deterministic evidence-linked Q&A, injection defenses, optional LLM and deterministic fallback |

### Causal evaluation design

Analysis is bounded by completed windows at `asOf`. Baselines and detection features are designed to exclude future observations. Synthetic evaluation uses leave-one-scenario-out partitions; authentic LogHub evaluation uses chronological 50% training, 20% validation and 30% held-out testing. Probability estimates are suppressed when calibration partitions lack sufficient samples or class diversity.

Root-cause rankings are hypotheses, not proof of causation. Forecast intervals and calibrated probabilities are empirical estimates, not guarantees of future behavior.

### Technology stack

| Layer | Technology |
| --- | --- |
| Application | Next.js 16, React 19, TypeScript 5.9 |
| UI | Tailwind CSS, Recharts, Lucide |
| Persistence | PostgreSQL, Drizzle ORM, local JSON development adapter |
| Security | jose, OIDC, signed sessions, role-based permissions |
| Monitoring | Node.js worker, PostgreSQL, configurable webhook destination |
| Verification | Vitest, Playwright, ESLint, TypeScript |

## Quick start

Prerequisites: Node.js 22 LTS, npm 10+, Python 3, curl and upstream network access for dataset acquisition.

```bash
git clone https://github.com/suryaravichandran006/LogPulse.git
cd LogPulse
npm ci
node scripts/fetch-loghub.mjs --fetch
node scripts/fetch-loghub.mjs --verify
npm run dev
```

Open http://localhost:3000. Use development/demo configuration locally; production disables demo authentication.

### Continuous monitoring

The separate [monitor worker](scripts/monitor.ts) runs maintenance, processing and alert-delivery loops with PostgreSQL connectivity, bounded connection pools and graceful shutdown.

Configure `DATABASE_URL`, `LOGPULSE_MONITOR_ORG`, `LOGPULSE_ALERT_URL` and `LOGPULSE_ALERT_SECRET` as appropriate. See [.env.example](.env.example) for telemetry configuration. Apply the database migrations before starting the worker.

```bash
npm run build:monitor
npm run monitor
```

The Compose configuration also exposes a monitor profile. Consult the deployment guide before enabling external telemetry or alert delivery.

## Evaluation

The following are previously reported repository measurements, not newly executed benchmarks.

### Synthetic incident suite — eight scenarios

| Detection method | Precision | Recall | F1 | Mean lead time |
| --- | ---: | ---: | ---: | ---: |
| Hybrid ML + statistics | 0.9655 | 0.7210 | 0.8256 | 30.7 min |
| Isolation Forest | 0.9688 | 0.7983 | 0.8753 | 58.6 min |
| Static threshold | 1.0000 | 0.5322 | 0.6947 | 5.7 min |

Hybrid false-positive rate: 0.0302; warned before onset: 85.7%; benign spike false-positive steps: 0. Static threshold warned before onset in 28.6% of cases. Isolation Forest false-positive rate: 0.0302. Synthetic root-cause top-1 accuracy at onset: 100%.

| Probability evaluation | Brier score | ECE | PR-AUC |
| --- | ---: | ---: | ---: |
| 4,752 out-of-scenario windows | 0.0454 | 0.0223 | 0.9000 |
| 2,508 pre-onset windows | 0.0609 | 0.0223 | 0.4820 |

### Authentic LogHub traces

| Dataset | Lines | Hybrid F1 | Isolation Forest F1 | Static threshold F1 |
| --- | ---: | ---: | ---: | ---: |
| OpenStack abnormal | 18,434 | 0.6667 | 1.0000 | 0.3636 |
| BGL | 10,676 | 0.6667 | — | 1.0000 |
| HDFS 2k | 2,000 | — | — | — |

OpenStack Isolation Forest precision and recall were both 1.0, with FPR 0.0; reported root-cause top-1 accuracy was 1.0. BGL hybrid recall was 1.0 with FPR 0.0385. HDFS reported recall 0.0 and FPR 0.0, with Brier 0.2851 and PR-AUC 0.6662.

OpenStack and BGL probability calibration was suppressed because the training partitions lacked adequate anomaly support or sample count. HDFS remains a known weakness: 68 of 69 anomalous lines are INFO-level incomplete block sequences poorly captured by error and latency counters. A dash denotes an unreported metric.

These dataset-specific results do not establish general production performance. Isolation Forest outperforms the hybrid detector on the reported synthetic F1 metric, while static thresholds outperform it on BGL. Dataset acquisition and SHA-256 verification are implemented in [fetch-loghub.mjs](scripts/fetch-loghub.mjs).

## Security and governance

- OIDC signature and claim validation through jose; automatic email-based account linking is blocked.
- Signed sessions, HMAC-bound CSRF protection, origin validation and server-side RBAC.
- Organization-scoped API resources and PostgreSQL-backed distributed rate limiting.
- Payload limits, prototype-pollution checks, secret redaction and CSV formula neutralization.
- Production disables demo login and seeding; storage fails closed without PostgreSQL unless local mode is explicitly selected.
- Remediation remains advisory and requires operator review.

These are implemented controls, not a claim of independent security certification.

## Verification

```bash
npm run lint
npm run typecheck
npm test
LOGPULSE_STORAGE_MODE=local npm run build
npm run test:e2e
```

## Deployment

Use PostgreSQL 16+ for production, a high-entropy session secret, enforced authentication and HTTPS-secured cookies. Configure trusted origins and bootstrap credentials as documented. Never deploy example credentials.

- [Architecture and causal invariants](docs/ARCHITECTURE.md)
- [HTTP and REST API reference](docs/API.md)
- [Deployment and operational configuration](docs/DEPLOYMENT.md)
- [Environment variables](.env.example)

## Repository guide

| Path | Responsibility |
| --- | --- |
| [src/app](src/app) | Next.js application and API entry points |
| [src/lib/engine](src/lib/engine) | Ingestion, ML, correlation, prediction and evaluation |
| [src/lib/server](src/lib/server) | API, security and monitoring services |
| [src/db](src/db) | Persistence and storage providers |
| [scripts](scripts) | Dataset acquisition and monitoring entry points |
| [docs](docs) | Architecture, API and deployment references |

---

[Portfolio](https://suryaravichandran006.github.io/Portfolio/)
