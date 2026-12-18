# LogPulse AI Production Deployment Guide

## Prerequisites

- **Node.js 22 LTS** & npm 10+
- **PostgreSQL 16+** (required in production unless explicitly running single-node `LOGPULSE_STORAGE_MODE=local`)
- **Docker 24+** and Docker Compose v2 (for containerized deployment)

## Environment Variables (Required in Production)

Copy `.env.example` and configure mandatory production variables:

| Variable | Requirement | Purpose |
|---|---|---|
| `NODE_ENV` | `production` | Disables demo login, disables demo user seeding, fails closed on missing DB/secrets. |
| `LOGPULSE_AUTH_MODE` | `enforced` | Requires signed sessions / bearer tokens for all workspace endpoints. |
| `LOGPULSE_SESSION_SECRET` | **Required, >=32 chars high-entropy** | HMAC signing key for session tokens, CSRF tokens, and OIDC transaction cookies. Generate with `openssl rand -hex 32`. |
| `DATABASE_URL` | **Required** (unless `LOGPULSE_STORAGE_MODE=local`) | PostgreSQL connection string (`postgresql://user:pass@host:5432/db`). |
| `LOGPULSE_BOOTSTRAP_ADMIN_EMAIL` / `LOGPULSE_BOOTSTRAP_ADMIN_PASSWORD` | Recommended for first deploy | Idempotently provisions the initial admin account when the users table is empty (password >=12 chars). |
| `LOGPULSE_SECURE_COOKIE` | `true` behind HTTPS | Controls the `Secure` attribute on `lp_session` and `lp_csrf` cookies. |
| `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI` | Optional | Enables enterprise OIDC SSO verified with `jose` JWKS signatures. |
| `LOGPULSE_TRUSTED_ORIGINS` | Comma-separated origins | Allowed `Origin`/`Referer` values for state-changing cookie requests. |

## Dataset Acquisition & Verification

Authentic LogHub traces (`HDFS_2k`, `BGL_2005-06-08`, `OpenStack_abnormal`) live in `data/loghub/` and are baked into the Docker image:

```bash
node scripts/fetch-loghub.mjs --verify
```

To re-fetch and regenerate the SHA-256 manifest from upstream Zenodo/GitHub mirrors:

```bash
node scripts/fetch-loghub.mjs --force
```

## Docker Compose Deployment

```bash
export POSTGRES_PASSWORD="$(openssl rand -hex 16)"
export LOGPULSE_SESSION_SECRET="$(openssl rand -hex 32)"
export LOGPULSE_BOOTSTRAP_ADMIN_EMAIL="admin@yourdomain.com"
export LOGPULSE_BOOTSTRAP_ADMIN_PASSWORD="Strong-Initial-Admin-Password!"
export LOGPULSE_SECURE_COOKIE="false" # set to true when terminated by TLS reverse proxy

docker compose up -d --build
```

The compose stack starts PostgreSQL 16 (`drizzle/0000_init.sql` mounted into `/docker-entrypoint-initdb.d`), waits for `pg_isready`, launches the non-root Next.js standalone runner (`nextjs:1001`) with `no-new-privileges:true` and `cap_drop: ALL`, and monitors `/api/health`.

## Standalone Node / Kubernetes Deployment

```bash
npm ci
NEXT_OUTPUT_STANDALONE=true LOGPULSE_STORAGE_MODE=local npm run build
NODE_ENV=production LOGPULSE_STORAGE_MODE=postgres DATABASE_URL=... LOGPULSE_SESSION_SECRET=... node .next/standalone/server.js
```

Use `GET /api/live` for Kubernetes liveness (process responds, independent of the database) and `GET /api/ready` for readiness (database health within a two-second response deadline; HTTP 503 otherwise). `GET /api/health` remains available for existing clients. On `SIGTERM`, `src/instrumentation.ts` drains active PostgreSQL pool connections cleanly within 4 seconds.
