# APEX Quality Engine v5

APEX is an agentic, self-healing quality engineering platform:
- **one test format and one runtime** behind many engines: browser, API, database, accessibility, visual, performance, security, email, MFA, PDF, file download, contract, chaos and AI evaluation;
- **drag-and-drop builders** for tests and for CI/CD quality workflows;
- **plain-language authoring** with replay before a test is saved;
- **policy-gated healing** with recovery-autonomy modes;
- **agent guardrails** that fail closed;
- **tamper-evident evidence**.

Version `5.0.0-alpha.1`. Readiness: **ALPHA, locally verified**. It is not production-ready. `docs/APEX_Quality_Engine_v5_Blueprint.pdf` holds the full blueprint, the mabl capability research and the evidence behind every claim.

## What v5 adds

- **Visual Test builder** (`#/builder`):
  - drag steps from a palette of 39 step types;
  - reorder by drag or with buttons;
  - edit in an inspector, with the test JSON updating live;
  - or type plain language and get validated steps.
- **Visual Workflow builder** (`#/workflow`):
  - drag nodes onto a canvas and connect ports;
  - set edges to run on success, on failure or always;
  - watch node status live as it runs, and approve gates in place;
  - export to GitHub Actions, GitLab CI, Jenkins, Azure Pipelines, CircleCI or Bitbucket.
- **Workflow engine**:
  - parallel DAG runs with retries, timeouts and human approvals;
  - cron schedules and HMAC-signed webhooks;
  - JUnit output;
  - the same engine runs in CI via `apex workflow run`.
- **Intelligence**:
  - failure triage with a verdict and next step, plus Jira and GitHub issue payloads;
  - test quality scores;
  - requirements traceability;
  - TestRail, Xray and Zephyr result export.
- **Runtime**:
  - learned waits;
  - recovery autonomy (off / try-and-fail / try-and-pass);
  - a read-only `db_query` step;
  - a `download` step;
  - load tests generated from functional tests.
- **Agents**:
  - guardrails and an approval queue with separation of duties;
  - MCP over streamable HTTP with bearer token, Origin allowlist and sessions, alongside stdio.

Every drag action has a keyboard or button alternative (WCAG 2.2 SC 2.5.7). Every console view is axe-clean in the e2e suite.

## Verified in this build

| Suite | Command | Result |
|---|---|---|
| Unit | `npm test` | 55/55 pass |
| Integration (incl. PostgreSQL `db_query`) | `APEX_TEST_PG_URL=… npm run test:integration` | 18/18 pass |
| Browser e2e (real Chrome, drag-and-drop) | `npm run test:e2e` | 17/17 pass |
| PostgreSQL 16 schema + RLS | migrations 0001–0003 + `tests/security/*.sql` | 48 tables with forced RLS; cross-tenant reads and writes blocked; agent self-approval blocked |
| OpenAPI contract (45 paths) | `openapi-spec-validator contracts/openapi/apex.v1.yaml` | OK |
| GitHub Actions CI | `.github/workflows/ci.yml` (ubuntu-24.04, Chrome, Postgres 16) | v5 green on GitHub (run 49014240912): every step, 0 tests skipped |

## Quick start

```bash
npm ci
npm test && npm run test:integration && npm run test:e2e
npm run serve -- --port 4100 --key dev-key   # console at http://localhost:4100
node apps/cli/src/apex.ts help
node apps/cli/src/apex.ts workflow run examples/workflows/release.json --approve deploy-ok --junit apex-results/junit.xml
node apps/cli/src/apex.ts workflow export examples/workflows/release.json --target github
```

Requires Node ≥ 22.18 (native TypeScript) and Chrome or Chromium (`APEX_CHROME` overrides the path).

## Not built yet (honest scope)

- Native mobile (Appium, emulators, real devices).
- Firefox and WebKit runs: only Chromium was verified.
- A PostgreSQL-backed core-api repository: it is in-memory (ADR-0005). Migration 0003 defines the v5 tables, but the API does not use them yet.
- Durable workflow runs: a run does not survive a restart of the process running it.
- Live LLM calls: the authoring model fallback is tested only with a fake model.
- Natural-language visual assertions.
- Hosted runners, SSO/SCIM/OIDC, BigQuery export, live Jira/TestRail/Slack/Teams delivery (payload builders only), and Kubernetes or Terraform deployment.

Directories whose README says `Status: SCAFFOLD` are charters only.

APEX is an independent design. It is not affiliated with mabl or any other vendor. Capability research on public mabl pages is in `docs/research/mabl-capability-inventory.md`.
