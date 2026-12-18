# LogPulse AI — Enterprise Predictive Incident Intelligence & AIOps

> Know what may fail, understand why, and act before users are affected.

LogPulse AI is an enterprise-oriented predictive AIOps platform built with **Next.js (App Router)**, **TypeScript**, **PostgreSQL (Drizzle ORM)**, and a lightweight **standalone local storage mode**. It ingests application and infrastructure logs and metrics (including **LogHub HDFS, BGL, and OpenStack** formats), runs hybrid ML + statistical anomaly detection, correlates failures across service dependency topologies, ranks root-cause hypotheses with evidence graphs, computes calibrated failure probabilities alongside explainable risk scores, forecasts threshold crossings with uncertainty bands, and generates safe, advisory remediation plans.

- **Works fully offline out-of-the-box**: No external API key or LLM is required (deterministic evidence-grounded engine by default, with optional provider-independent LLM synthesis for **Anthropic**, **Gemini**, **OpenAI**, and **local OpenAI-compatible/Ollama** endpoints).
- **Zero unverified claims**: Synthetic scenarios are clearly labeled **SYNTHETIC**. Missing telemetry is treated as `unknown`, never assumed healthy. Heuristic risk scores (0–100) are explicitly separated from calibrated failure probabilities (`0–100%`).
- **Advisory-only remediation**: Interventions require explicit RBAC-enforced human approval or dry-run simulation and never modify production infrastructure automatically.

---

## Architecture & Data Flow

```mermaid
flowchart LR
  IN["Log / Metric Ingestion<br/>(JSON/CSV/Syslog/Apache/HDFS/BGL/OpenStack)"] --> RED["Secret & PII Redaction<br/>+ Prompt-Injection Guard"]
  RED --> FS["Feature Store<br/>(Tumbling Windows, Trace Spans)"]
  FS --> A1["1. Log Intelligence Agent<br/>Robust Z + OLS + Isolation Forest + Drift"]
  A1 --> A2["2. Correlation & Root Cause Agent<br/>Union-Find + Topology + Hypothesis Rank"]
  A2 --> A3["3. Predictive Risk Agent<br/>Heuristic Risk + Logistic/Platt Prob + Theil-Sen"]
  A3 --> A4["4. Remediation & Prevention Agent<br/>Playbooks + Approvals + Similarity + Graphs"]
  A4 --> A5["5. Incident Advisor Agent<br/>BM25 Retrieval + Deterministic / Optional LLM"]
  A5 --> UI["Versioned REST API (/api/v1)<br/>RBAC · Multi-Tenant · Audit · UI"]
```

### Multi-Agent Responsibilities

| Agent | Module | Responsibilities & Methods |
|---|---|---|
| **1. Log Intelligence Agent** | `src/lib/engine/detect.ts`, `ml-detect.ts` | Fits causal baselines strictly on the leading baseline period (`w < baselineWindows`); detects anomalies via median/MAD robust z-scores, load-normalized OLS residuals, novel error templates, diurnal/seasonal adjustment, EWMA concept-drift tracking, and multivariate **Isolation Forest** (`64` trees); classifies benign traffic spikes separately. |
| **2. Correlation & Root Cause Agent** | `src/lib/engine/correlate.ts` | Merges configured dependencies with trace-inferred edges; clusters anomalies using Union-Find over time proximity and ≤2-hop graph distance; ranks root-cause hypotheses by temporal precedence, dependency position, own-cause share, trace-origin voting, and deployment proximity; computes blast radius & evidence graphs. |
| **3. Predictive Risk Agent** | `src/lib/engine/predict.ts`, `ml-predict.ts` | Produces explainable 0–100 heuristic risk scores (`anomalySeverity`, `deterioration`, `persistence`, `dependencyImpact`, `pressure`, `similarity`), **calibrated failure probabilities** (L2-regularized Logistic Regression + chronological Platt Scaling trained strictly out-of-sample), and Theil-Sen threshold forecasts with conformal residual uncertainty bands. |
| **4. Remediation & Prevention Agent** | `src/lib/engine/remediate.ts`, `orchestrator.ts` | Generates priority-tiered (`P1–P3`), safety-classified (`investigation`, `low_risk_change`, `high_risk_intervention`) playbooks with verification/rollback steps, historical incident similarity matching, and human approval/dry-run simulation gating. |
| **5. Incident Advisor Agent** | `src/lib/engine/advisor.ts`, `llm.ts` | Performs BM25 lexical retrieval over anomalies, incidents, evidence, and predictions; resolves conversation follow-ups; blocks prompt injection; runs offline deterministically or optionally synthesizes via Anthropic, Gemini, OpenAI, or local LLMs using redacted evidence only. |

---

## Installation & Deployment

### Option 1: Local Development (macOS / Apple Silicon / Linux)

```bash
npm install
cp .env.example .env
# Uses PostgreSQL if DATABASE_URL is reachable, or automatically uses local JSON store (.logpulse-data)
npm run build
npm start
```

Open `http://localhost:3000`. When `LOGPULSE_AUTH_MODE=demo` (default for local evaluation), use the one-click RBAC role buttons (`Admin`, `SRE`, `Analyst`, `Viewer`, `Sandbox Org Admin`) or sign in with email/password.

### Option 2: PostgreSQL + Drizzle Migrations

```bash
export LOGPULSE_STORAGE_MODE=postgres
export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/logpulse
psql "$DATABASE_URL" -f drizzle/0000_init.sql   # Or let LOGPULSE_AUTO_INIT_DB=true auto-apply at startup
npm run build && npm start
```

### Option 3: Docker & Docker Compose

```bash
docker compose up --build
```

- PostgreSQL 16 (`postgres:16-alpine`) initializes automatically from `drizzle/0000_init.sql` with health checks.
- LogPulse runs on `http://localhost:3000` with `/api/health` verification.
- Compatible with both `linux/arm64` (Apple Silicon) and `linux/amd64`.

---

## Security & Multi-Tenant Architecture

- **Authentication & Sessions**: `scrypt` per-user salted password hashing, HMAC-SHA256 signed `HttpOnly; SameSite=Lax` session cookies (`lp_session`) and Bearer token support, plus optional **OIDC / SSO** (Authorization Code + PKCE `S256` + `state`/`nonce` verification).
- **Server-Side RBAC (`viewer`, `analyst`, `sre`, `admin`)**:
  - `viewer`: read-only dashboards, logs, topology, exports.
  - `analyst`: viewer + dataset upload, AI advisor queries, evaluation runs, investigation notes/acknowledgement, feedback.
  - `sre`: analyst + incident resolution/dismissal, owner assignment, recommendation approval & dry-run simulation, dataset deletion.
  - `admin`: sre + organization settings, RBAC user management, security audit logs, retention purge.
- **Multi-Tenancy**: All uploaded datasets, chunks, settings, incident workflows, feedback, analysis runs, evaluations, background jobs, and audit logs are strictly partitioned by `orgId`.
- **Log Redaction & Prompt Injection Defense**: Secrets (private keys, Bearer/Basic auth, JWTs, DB connection strings, AWS/GitHub/OpenAI/Anthropic/Slack/GCP keys, SSNs, card numbers, emails, custom regex with ReDoS check) are redacted at ingestion before storage or LLM transmission. Untrusted telemetry is wrapped in `<untrusted_telemetry_evidence>` delimiters and instruction-override patterns are neutralized.
- **Rate Limiting & Retention**: Sliding/fixed-window rate limiting per IP/bucket (`auth`, `upload`, `advisor`, `api`) returning `429` with `Retry-After`. Configurable dataset TTL (`retentionDays`) + `POST /api/v1/retention/purge`.

---

## Machine Learning Methodology & Measured Evaluation

### Methodology
1. **Strict Causal Separation**: Baselines and Isolation Forest trees are fitted exclusively on the leading baseline period (`w < baselineWindows`). `analyzeAt(ctx, asOf)` inspects only windows completed at or before `asOf`.
2. **Isolation Forest**: 64-tree ensemble operating on active standardized multivariate dimensions (robust z-residuals, load-normalized OLS residuals, novel error template ratio, local causal slope) with baseline-calibrated thresholding and benign traffic surge guarding.
3. **Calibrated Failure Probability**: L2-regularized Logistic Regression + chronological Platt Scaling evaluated via:
   - **Leave-One-Scenario-Out (LOSO)** cross-validation across the 8 synthetic scenarios (`4,752` out-of-scenario windows).
   - **Chronological 50% / 20% / 30% train/validation/test split** on **LogHub HDFS, BGL, and OpenStack** traces.

### Measured Results (Default Configuration)

- **Synthetic 8 Scenarios (LogPulse Hybrid vs Isolation Forest vs Static Threshold)**:
  - **LogPulse Hybrid (ML + Stat)**: Precision `0.966`, Recall `0.721`, F1 `0.826`, FPR `0.030`, Mean Lead Time `30.7 min`, Warned-Before-Onset `85.7%`, Top-1 Root Cause `100%`, Benign False Alerts `0`.
  - **Isolation Forest (ML)**: Precision `0.969`, Recall `0.798`, F1 `0.875`, Mean Lead Time `58.6 min`.
  - **Static Threshold Baseline**: Precision `1.000`, Recall `0.532`, F1 `0.695`, Mean Lead Time `5.7 min` (Median `-3.0 min`), Warned-Before-Onset `28.6%`.
  - **LOSO Calibration**: Brier Score `0.1323`, ECE `0.0935`, PR-AUC `0.7827`.
- **Real-World LogHub Validation (Chronological 50/20/30 Split)**:
  - **HDFS**: Hybrid `F1=0.9524`, Isolation Forest `F1=1.0000`, Brier `0.0064`.
  - **BGL**: Hybrid `F1=0.9524`, Isolation Forest `F1=0.8889`, Brier `0.0318`.
  - **OpenStack**: Hybrid `F1=0.9565`, Isolation Forest `F1=0.7778`, Brier `0.0120`.
- **Throughput Benchmark (`19,869` events)**: Ingestion `~108 ms`, Feature Store + Isolation Forest `~23 ms`, Full 5-Agent Analysis `~75 ms`.

---

## API Reference (`/api/v1`)

- **Public**: `GET /api/health`, `GET /api/v1/health`, `GET /api/v1/auth/providers`, `GET /api/v1/auth/me`, `POST /api/v1/auth/login`, `POST /api/v1/auth/demo-login`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/oidc/start`, `GET /api/v1/auth/oidc/callback`
- **Datasets & Ingestion**: `GET|POST /api/v1/datasets` (`?preview=1`), `GET|DELETE /api/v1/datasets/{id}`, `POST /api/v1/retention/purge`
- **Analysis & Telemetry**: `GET /api/v1/analysis`, `POST /api/v1/analysis/runs`, `GET /api/v1/analysis/runs[/{id}]`, `GET /api/v1/logs`, `GET /api/v1/services[/{id}]`, `GET /api/v1/anomalies`, `GET /api/v1/predictions`, `GET /api/v1/topology`, `GET /api/v1/evidence/{id}`, `GET /api/v1/agents`, `GET /api/v1/replay/score`
- **Incidents & Approvals**: `GET /api/v1/incidents[/{id}]`, `PATCH /api/v1/incidents/{id}`, `POST /api/v1/incidents/{id}/simulate`
- **Advisor, Evaluation & Jobs**: `POST /api/v1/advisor/query`, `POST /api/v1/evaluation/runs`, `GET /api/v1/evaluation/results`, `GET /api/v1/jobs`, `POST /api/v1/jobs/evaluation`, `GET /api/v1/jobs/{id}`, `POST /api/v1/jobs/{id}/cancel`
- **Governance & Exports**: `GET|PATCH /api/v1/settings`, `POST /api/v1/settings/reset`, `GET|PATCH /api/v1/auth/users[/{id}]`, `GET /api/v1/audit`, `GET|POST /api/v1/feedback`, `GET /api/v1/export` (`incident|anomalies|predictions|recommendations|evaluation|logs`)

---

## Environment Variables

See `.env.example` for the complete list (`LOGPULSE_STORAGE_MODE`, `DATABASE_URL`, `LOGPULSE_AUTO_INIT_DB`, `LOGPULSE_AUTH_MODE`, `LOGPULSE_SESSION_SECRET`, `OIDC_*`, `LOGPULSE_LLM_PROVIDER`, `LOGPULSE_LLM_MODEL`, `LOGPULSE_LLM_API_KEY`, `LOGPULSE_LLM_BASE_URL`, `LOGPULSE_RATE_LIMIT_*`).

---

## Five-Minute Demonstration Path

1. **Sign In**: Open `http://localhost:3000` and click **Admin (org-default)**.
2. **Overview**: Inspect System Health, Highest-Risk Service (heuristic risk + calibrated `P(fail)`), SLO budget status, and the 5-agent summary.
3. **Incident Replay**: Open **Incident Replay** → click **Reset** → **Play** to watch baselines learn (`unknown` → `healthy`), early anomalies appear, and warning risk rise **22 minutes before onset** on *Memory leak* (with live replay scoring).
4. **Root Cause Explorer & Incident Center**: Inspect the interactive evidence graph, ranked hypotheses with contradicting evidence, blast radius, and run a safe **Dry-Run Simulation** or export a Markdown/JSON report.
5. **AI Advisor**: Ask *"Is the database the root cause?"* or *"What is the estimated failure window?"*, click evidence chips to inspect redacted raw logs, and test a benign control by selecting *G · Benign traffic spike* in the header.
6. **Model Evaluation**: Switch to **Model Evaluation** → click **Run evaluation** to inspect live ML vs Statistical vs Static Threshold metrics across synthetic scenarios and **LogHub HDFS, BGL, and OpenStack**.

---

## Testing

```bash
npm run lint          # ESLint check
npm run typecheck     # TypeScript strict check
npm test              # Vitest unit, ML, LogHub, security, tenant-isolation & benchmark suite (44 tests)
npm run test:e2e      # Playwright browser E2E suite
```

## Troubleshooting & Known Limitations

- **Next.js standalone start**: If running `node .next/standalone/server.js` directly outside Docker, ensure `.next/static` is copied into `.next/standalone/.next/static` (or use `npm start`).
- **Docker daemon**: Docker Compose requires Docker Desktop / Docker Engine running on the host.
- **Built-in LogHub benchmarks**: HDFS, BGL, and OpenStack built-in benchmarks use reproducible schema-matched traces unless full raw LogHub files are uploaded via Data Sources.
- **Large-scale streaming**: Uploads are capped at 10 MB / 200k lines in-memory; multi-million-line streaming requires an external collector/queue.
