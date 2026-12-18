# LogPulse AI

**Causal, explainable predictive observability & incident intelligence platform.**  
LogPulse AI turns multi-service production logs and embedded telemetry into correlated root-cause hypotheses, calibrated future failure probabilities, conformal threshold-crossing forecasts, and operator-approved remediation plans — running deterministically offline with zero required external API keys.

---

## Key Capabilities & Guarantees

- **Zero Future-Data Leakage**: All baseline estimation, Isolation Forest scoring, causal risk timelines, and failure forecasting inspect only completed windows up to `asOf`.
- **5-Agent Sequential Pipeline**:
  1. `Log Intelligence Agent` — Robust median/MAD z-scores, load-normalised OLS residuals, Isolation Forest (`64` trees), template novelty detection, and benign traffic-surge suppression.
  2. `Correlation & Root Cause Agent` — Temporal proximity, trace co-occurrence, topology dependency directionality, and ranked cause hypotheses with supporting evidence IDs.
  3. `Predictive Risk & Forecast Agent` — Explainable 0–100 risk decomposition, SLO error-budget burn rates, finite-sample conformal residual bands over Theil-Sen trends, and chronologically calibrated failure probabilities (Leave-One-Scenario-Out Logistic Regression + independent-validation Platt Scaling, suppressed cleanly whenever training/validation partitions lack support).
  4. `Remediation Agent` — Stage-specific actionable steps with prerequisites, verification criteria, rollback steps, and approval workflows (no autonomous execution).
  5. `Advisor Agent` — Deterministic grounded Q&A with evidence links and prompt-injection defense; optional external LLM enhancement (`LOGPULSE_LLM_PROVIDER`) with automated secret redaction and deterministic fallback.
- **Authentic Real-World LogHub Benchmarks**: Reproducible acquisition & SHA-256 verification (`scripts/fetch-loghub.mjs`) of public HDFS (`HDFS_2k.log`), BlueGene/L (`BGL_2005-06-08.log`), and OpenStack (`OpenStack_abnormal.log`) traces evaluated on strict `50% train / 20% validation / 30% test` chronological splits.
- **Production Security & Multi-Tenancy**:
  - `jose`-verified OIDC SSO (`RS256`/JWKS signature, `iss`, `aud`, `exp`, strict timing-safe `nonce`, `email_verified=true`) with automatic email-based account linking blocked (`409 Conflict`).
  - Demo authentication & demo user seeding unconditionally disabled when `NODE_ENV=production`.
  - Fail-closed session secret (`LOGPULSE_SESSION_SECRET` ≥ 32 chars, high entropy in production) and fail-closed PostgreSQL storage guard in production unless explicitly opted into `LOGPULSE_STORAGE_MODE=local`.
  - Double-submit HMAC-bound CSRF protection + `Origin`/`Referer`/`Sec-Fetch-Site` validation, atomic distributed rate limiting (`rate_limits` PostgreSQL table), strict payload size limits (`413`), prototype-pollution rejection, CSV formula neutralization, and secret redaction across logs, rejected records, exports, audits, and LLM calls.

---

## Verified Evaluation Results (Measured After Remediation)

### 8-Scenario Synthetic Suite (LOSO Cross-Validation)
- **Step-level detection (LogPulse Hybrid ML + Stat)**: Precision `0.9655`, Recall `0.7210`, F1 `0.8256`, FPR `0.0302`, Mean lead time `30.7 min`, Warned before onset `85.7%`, Benign spike FP steps `0`.
- **Step-level detection (Isolation Forest only)**: Precision `0.9688`, Recall `0.7983`, F1 `0.8753`, FPR `0.0302`, Mean lead time `58.6 min`.
- **Static Threshold baseline**: Precision `1.0000`, Recall `0.5322`, F1 `0.6947`, Mean lead time `5.7 min`, Warned before onset `28.6%`.
- **Root-cause top-1 accuracy (at onset)**: `100%`.
- **Failure probability calibration (4,752 out-of-scenario windows)**: Brier score `0.0454`, ECE `0.0223`, PR-AUC `0.9000` (pre-onset 2,508 windows: Brier `0.0609`, ECE `0.0223`, PR-AUC `0.4820`).

### Authentic LogHub Benchmarks (Chronological `50% / 20% / 30%` Split)
- **LogHub OpenStack (`OpenStack_abnormal.log`, 18,434 lines)**: Isolation Forest achieves `F1 = 1.0000` (Precision `1.0`, Recall `1.0`, FPR `0.0`) vs Hybrid `F1 = 0.6667` and Static Threshold `F1 = 0.3636`; Root-cause top-1 accuracy `1.0`; probability calibration honestly suppressed (`all 4 real VM anomalies occur after the 50% training cutoff`).
- **LogHub BGL (`BGL_2005-06-08.log`, 10,676 lines)**: Hybrid achieves `Recall = 1.0`, `F1 = 0.6667`, FPR `0.0385`; Static Threshold `F1 = 1.0`; probability calibration honestly suppressed (`18` active training windows `< 20` minimum).
- **LogHub HDFS (`HDFS_2k.log`, 2,000 lines)**: Probability calibration active (`Brier = 0.2851`, `PR-AUC = 0.6662`), `FPR = 0.0`, `Recall = 0.0` (known limitation: 68/69 anomalous lines in `HDFS_2k` are `INFO`-level incomplete block sequences structurally indistinguishable by error/latency counters).

---

## Quick Start

### Local Development
```bash
npm ci
# Clean checkouts require Python 3, curl and upstream network access.
node scripts/fetch-loghub.mjs --fetch
node scripts/fetch-loghub.mjs --verify
npm run dev
```

### Verification Commands
```bash
npm run lint
npm run typecheck
npm test
LOGPULSE_STORAGE_MODE=local npm run build
npm run test:e2e
```

### Documentation
- [Architecture Overview](docs/ARCHITECTURE.md)
- [HTTP & REST API Reference](docs/API.md)
- [Production Deployment Guide](docs/DEPLOYMENT.md)
