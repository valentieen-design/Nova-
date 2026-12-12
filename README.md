# APEX Quality Engine v4

Agentic, self-healing, multi-modality quality engineering platform: one canonical test DSL, one runtime, many engines (browser, API, accessibility, visual, performance, security, email, MFA, PDF, contract, chaos, AI evaluation), with a live debugger, policy-gated healing, change-validation gates and tamper-evident evidence.

Version `4.0.0-alpha.1`. Readiness: **ALPHA, locally verified**. It is not production-ready. See `docs/APEX_Quality_Engine_v4_Blueprint.pdf` for the full blueprint and the evidence behind every claim.

## Verified in this build

| Suite | Command | Result |
|---|---|---|
| Unit | `npm test` | 38/38 pass |
| Integration | `npm run test:integration` | 10/10 pass |
| Browser e2e (real Chrome) | `npm run test:e2e` | 15/15 pass |
| PostgreSQL 16 schema + RLS | migrations 0001, 0002 + `tests/security/*.sql` | 39 tables with forced RLS, cross-tenant writes blocked |
| OpenAPI contract | `openapi-spec-validator contracts/openapi/apex.v1.yaml` | OK |
| GitHub Actions CI | `.github/workflows/ci.yml` (ubuntu-24.04, Postgres 16 service) | All steps green on GitHub |

## Quick start

```bash
npm ci
npm test && npm run test:integration && npm run test:e2e
npm run serve -- --port 4100 --key dev-key   # console at http://localhost:4100
node apps/cli/src/apex.ts help
```

Requires Node ≥ 22.18 (native TypeScript) and Chrome or Chromium (`APEX_CHROME` overrides the path).

## Not built yet (honest scope)

These are not implemented:
- Native mobile (Appium).
- Firefox and WebKit runs: only Chromium was available to verify.
- A PostgreSQL-backed core-api repository: it is in-memory for now (ADR-0005).
- Hosted runners.
- SSO, SCIM and OIDC.
- Live Jira, TestRail, Slack and Teams connectors: only the payload builders and a signed webhook delivery exist.
- LLM-backed authoring: model calls are pluggable but untested.
- Kubernetes and Terraform deployment.

Directories whose README says `Status: SCAFFOLD` are charters only.

APEX is an independent design. It is not affiliated with mabl or any other vendor.
