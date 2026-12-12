# services/workflow-engine

Status: IMPLEMENTED (v5; tested in `tests/unit/v5.test.ts`, `tests/integration/v5.integration.test.ts` and `tests/e2e/v5-builders.test.ts`)

A DAG engine for visual CI/CD quality pipelines. It provides:
- validation;
- parallel execution with a concurrency cap;
- retries and timeouts;
- success, failure and always edges;
- human approvals;
- a safe expression grammar;
- cron scheduling;
- HMAC-signed webhooks with a replay window;
- JUnit output;
- export to GitHub Actions, GitLab CI, Jenkins, Azure Pipelines, CircleCI and Bitbucket Pipelines.

See ADR-0007.
