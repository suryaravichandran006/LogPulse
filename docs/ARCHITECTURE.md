# LogPulse AI Architecture

## High-Level Topology

```
Browser / API Client
  │  (HTTP + Cookie/CSRF or Bearer Token + X-Request-Id)
  ▼
Next.js 16 App Router (src/app/ + src/instrumentation.ts)
  ├── API Catch-All Gateway: src/app/api/v1/[...path]/route.ts -> src/lib/server/router.ts
  │     ├── Auth & CSRF Guard: src/lib/server/auth.ts (HMAC session + jose OIDC + Origin/CSRF)
  │     ├── Rate Limiter: src/lib/server/rate-limit.ts (atomic Postgres / local bucket)
  │     ├── Observability: src/lib/server/logger.ts (JSON redacted logs) + metrics.ts
  │     └── Handlers: src/lib/server/app.ts
  ├── Health Endpoint: src/app/api/health/route.ts
  └── 5-Agent Causal Engine: src/lib/engine/
        ├── ingest.ts        -> Multi-format log parser + secret redaction + template miner
        ├── features.ts      -> Windowed causal feature store + p95 tail latency + binary search ranges
        ├── detect.ts        -> Robust Z + OLS load-normalization + single-pass causal snapshots
        ├── ml-detect.ts     -> Deterministic 64-tree Isolation Forest + seasonal/drift adjustment
        ├── correlate.ts     -> Precomputed topology reachability + incident clustering
        ├── predict.ts       -> Heuristic risk, SLO burn, Theil-Sen + conformal intervals
        ├── ml-predict.ts    -> Regularized Logistic Regression + disjoint Platt calibration + tie-safe PR-AUC
        ├── ml-model-cache.ts-> Bounded LRU cache for LOSO trained models + future-horizon labels
        ├── remediate.ts     -> Evidence-backed mitigation playbooks + approval state
        ├── advisor.ts / llm.ts -> Grounded Q&A + injection firewall + optional external LLM
        └── loghub.ts / evaluate.ts -> Authentic LogHub & chronological LOSO evaluation
  ▼
Persistence Layer: src/db/provider.ts -> PostgresStore (src/db/pg-store.ts) | LocalJsonStore (dev/explicit local)
```

## Storage & Graceful Shutdown

- `src/db/provider.ts` connects to PostgreSQL (`drizzle-orm/node-postgres`) when `DATABASE_URL` is configured and runs idempotent schema initialization via `ensurePostgresSchema()` (`src/db/migrate.ts`).
- When `NODE_ENV=production`, `getStore()` fails closed if `DATABASE_URL` is missing or unreachable unless `LOGPULSE_STORAGE_MODE=local` is explicitly set.
- `src/instrumentation.ts` hooks `SIGTERM` and `SIGINT` in Next.js server startup to invoke `shutdownStore()` and cleanly drain PostgreSQL connections.

## Causal & ML Safety Invariants

1. **Causal Feature Store**: Baseline statistics (`median`, `MAD`, OLS load slope, Isolation Forest training vectors) are fitted solely over `[store.start, store.baselineEndMs)` — future samples are never read even when windows are incomplete.
2. **Disjoint Train / Validation / Test**:
   - Synthetic suite: Leave-One-Scenario-Out (`SCENARIOS` minus target) split into disjoint LR training scenarios and 2 independent Platt validation scenarios.
   - LogHub benchmarks: Chronological `50%` train / `20%` validation (Platt scaling) / `30%` strictly held-out test.
   - When training or validation lacks sufficient sample count (`>= 20` train, `>= 8` val) or class diversity (`>= 2` positives and `>= 2` negatives per split), `trainedModel.calibrated` is set to `false` and `failureProbability` returns `null`.
3. **Single-Pass Window Snapshots**: `causalAnomaliesByWindow()` precomputes exact causal window states in $O(W)$ instead of repeating $O(W)$ scans per window, eliminating quadratic overhead during model training and evaluation.
