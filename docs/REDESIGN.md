# LogPulse frontend handover

18 December 2026 · Local working tree based on main at 6880140

## Readiness

The redesign covers all 14 screen entry points. The production build and 67 automated tests pass. The local development browser run produced 57 JPEGs in screenshots/redesign and screenshots/LogPulse-redesign.zip. The standalone production browser suite, a clean upstream download and Docker runtime verification are outstanding. Keep the original screenshots for comparison. No new visual baseline has been approved.

## Screen and workflow map

The original screenshots showed a small centered sign-in form, a crowded header, repeated historical notices, long incident and configuration pages, and dense technical panels. The implementation moves provenance into the header, shortens the default views and keeps detailed records accessible through selectors, disclosures and drawers. The table describes implemented behavior. The browser result has yet to be inspected.

| Screen | Change | Preserved workflow |
| --- | --- | --- |
| Sign-in | Split layout, vector signal mark, password visibility and inline errors | Password sessions, provider-gated OIDC and demo roles |
| Overview | Four metrics, time range, priority investigation, ranked services and small trend charts | Data cutoff, health, coverage, risk, evidence and recommendations |
| Incident Center | Search, sorting, status and service filters, quick preview, collapsible anomalies | Incident links, evidence, anomaly CSV and recommendation JSON |
| Incident detail | Summary, root cause, evidence, impact, remediation, similar incidents and notes | Acknowledge, assign, mitigate, resolve, dismiss, approve, simulate, annotate and export |
| Predictive Intelligence | Service comparison, score and probability summary, selectable forecast and expandable explanation | Horizons, model limitations, evidence and threshold estimates |
| Root Cause Explorer | Focused initial graph with optional detailed evidence, search and relationship selector | Incident selection, time and severity filters, path highlighting and hypothesis inspector |
| Service Topology | Interactive dependency map and source filter with contextual links | Configured and inferred dependencies, health and downstream exposure |
| Log Explorer | Primary query row, advanced filters, current-page severity counts and event drawer | Paginated redacted messages, trace and related event filters, export and advisor links |
| Incident Replay | Playback, completed-window stepping, jump to end and cutoff-specific score requests | Historical windows and measured lead times |
| AI Advisor | Starter questions, multiline composer, mode disclosure and linked evidence | Context, follow-ups and configured provider behavior |
| Agent Activity | Expandable stages, compact input/output summaries and metadata | Five-agent sequence, durations, retries, tool actions, evidence, handoffs and rerun |
| Model Evaluation | Hybrid summary, performance, LogHub, scenarios and methodology sections | Direct and background execution, calibration, weak results, limitations and exports |
| Data Sources | Source filters, drop target, preview and mapping | Upload, analysis selection, ingestion report, delete and reset |
| Settings | Six sections, dirty state, discard and destructive confirmations | Detection, forecasts, SLOs, dependency editing, privacy, retention, access, feedback and audits |

## Architecture and scope

- The existing Next.js App Router, client context, typed engine results, server routes, cookies and CSRF flow remain in place. The runtime server, analytics, schema and permission checks have no changes. Only regression tests changed under the server directory.
- Shared tokens and responsive rules live in src/app/globals.css. The identity uses src/app/icon.svg. Shell and AppProvider own navigation, search, provenance, authentication state and persisted preferences. The common UI primitives include Sections, Card, Stat, badges, buttons and fields. Drawer uses the native modal dialog for log and evidence inspection.
- GraphView extends the existing SVG layout with viewport controls, node search, relationship filtering and an overview map. Recharts handles the data charts. The UI excludes unscored baseline windows from observed system risk. No new npm packages or lockfile changes were needed.
- The CI preparation step now requires Python 3 and curl. The existing Node fetch command invokes scripts/provision-loghub.py. It restores ignored logs and checks SHA-256 before writing. The tracked labels and manifest stay in Git. The BGL slice uses the printed calendar date in column three. The epoch values span a UTC day boundary. No upstream archives or additional raw datasets are committed.

## Verification evidence

| Check | Local result |
| --- | --- |
| npm run lint, npm run typecheck, git diff --check | Passed |
| npm test | 67 passed in 5 files, 5.05 seconds in the last run. Vite warned about a future config loader change. |
| Component tests | 14 entry renders with a test context and seeded engine data, plus graph bounding boxes and pairwise intersection checks. Settings renders its initial loading state. These checks do not exercise browser layout. |
| Server and engine tests | Include authentication, OIDC token verification, permissions, tenant boundaries, redaction, CSRF, rate limiting, analytics and replay. New API coverage checks workflow persistence, approval, exports and severity filtering. |
| Production build | LOGPULSE_STORAGE_MODE=local npm run build passed. Next 16.4.6 compiled in 1.535 seconds and generated 15 static pages. CSS measured 39,198 bytes and 8,778 bytes with gzip. Browser performance and Core Web Vitals were not measured. |
| LogHub | All seven manifest checks passed. Local archive fixtures rebuilt all five ignored log files byte-for-byte and a corrupt copy was rejected. The environment could not resolve zenodo.org, so the upstream archive layout and GitHub download path remain unverified. |
| Browser and responsive checks | Playwright listed five tests. The web server failed with listen EPERM on port 3100. A separate loopback bind also failed. Chrome, Chromium headless shell and WebKit could not launch in this session. The standalone Playwright suite did not run. A separate in-app browser reached port 3000 and verified demo sign-in and sign-out, all 14 screens at 1440 × 960 in dark and light themes and 390 × 844 in dark mode, tablet search, evidence and log drawers, filters, graph selection, advisor response, comparison, agent trace and evaluation. All three LogHub results were labeled authentic. Fixed overflow on Incident Center, Root Cause Explorer and Replay and rechecked the affected layouts. Replay moved from 11:50 to 11:55 UTC and back. The Next.js development badge is visible in some captures. The local development console warned about eval being blocked by CSP. Security headers are unchanged. |
| Accessibility | Implemented focus indicators, skip link, native dialogs, keyboard search, graph keyboard activation, reduced motion and accessible labels. Keyboard traversal, assistive technology and measured contrast have no browser sign-off. |
| Docker | Compose configuration validated with ephemeral values. Docker Desktop showed Engine running and zero running containers. The Docker socket denied access. Image build, application startup and PostgreSQL migrations were not exercised here. |
| GitHub Actions | The GitHub query returned no runs for the local base commit. No changes were pushed and the modified workflow has no verified remote result. |

## Remaining acceptance work

1. Run the following on a browser-enabled Mac or CI runner with an isolated test checkout. The Playwright configuration launches the production server on port 3100 and resets its dedicated .logpulse-e2e-data directory.
   
   ```sh
   node scripts/fetch-loghub.mjs --fetch
   node scripts/fetch-loghub.mjs --verify
   LOGPULSE_STORAGE_MODE=local npm run build
   npm run test:e2e
   ```

2. Compare the development JPEGs with the production PNGs written by tests/e2e/redesign.spec.ts under screenshots/redesign/dark, light, responsive and interactions. Original PNGs remain in screenshots. The suite targets 1440 × 960 in both themes, 390 × 844 mobile and selected tablet interactions at 820 × 1024. Check the full overview, chart ticks, graph edge routing, extreme labels, focus restoration, dialogs, narrow tables and overflow. Review the captures before creating any Playwright snapshots. Only after approval, use LOGPULSE_COMPARE=1 with the Playwright snapshot update option to establish baselines, then repeat with LOGPULSE_COMPARE=1 without updates to compare.
3. Exercise the remaining browser paths manually, especially a real configured SSO round trip, file upload, cross-role behavior, all triage and feedback actions, settings navigation with unsaved edits, forecast comparison, replay and export downloads. Verify each state against the server. The rendered-markup tests do not substitute for these checks.
4. Verify the clean upstream acquisition, Docker build, PostgreSQL-backed deployment and hosted workflow. Review upstream usage terms before redistributing benchmark data.

## Five-minute demonstration

Use a seeded scenario and keep the historical synthetic indicator visible. Start at Overview, open the priority incident and follow its evidence into the graph. Compare services in Predictive Intelligence. Advance Replay to the measured warning and onset if available. Ask the Advisor what to investigate first, expand the agent handoffs and finish with the LogHub and Methodology sections. Report missing estimates and weak metrics as shown.
