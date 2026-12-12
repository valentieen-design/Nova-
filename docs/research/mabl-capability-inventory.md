# mabl public capability inventory and APEX v5 gap closure

Status: RESEARCH (read 12 Dec 2026)

**Source.** 30 public pages on www.mabl.com, fetched in this session. The fetch list included the trial landing page `/lp/software-test-automation-trial`, with its tracking parameters removed.

**Scope.** Everything below is what mabl *says publicly*. mabl's internal architecture is UNKNOWN and is not modelled here. Quotes are kept short; the rest is paraphrased.

**APEX is an independent design.** It is not affiliated with mabl.

## 1. Inventory, grouped by area

| # | Area | mabl public claim (paraphrased) | Source page |
|---|---|---|---|
| M1 | Authoring | Tests are generated from natural language, pasted acceptance criteria, or Jira tickets via Atlassian Rovo. They can then be iterated in plain language. | /active-coverage, /platform |
| M2 | Authoring | "Multiple tests can be generated in parallel in the cloud". Generation can be triggered from the browser, the CLI or the IDE via MCP. | /active-coverage |
| M3 | Authoring | A test is replayed to confirm it passes before it is saved. | /ai-testing-tools, /integrations/jira |
| M4 | Authoring | The Trainer and low-code editor "turn clicks into resilient automated tests". | /increase-test-coverage, trial LP |
| M5 | Authoring | Agent instructions give situation-specific guidance for agent edits. | /eliminate-manual-maintenance |
| M6 | Governance | Agent guardrails: deterministic control over which actions run freely, which need approval and which are blocked. | /eliminate-manual-maintenance |
| M7 | Assertions | Visual assertions written in natural language, with "No selectors. No image diffing configuration." | /active-coverage |
| M8 | AI apps | Intent-based assertions for non-deterministic LLM output; guardrail and safety checks; chatbot conversations. | /ai-application-testing |
| M9 | Maintenance | Adaptive auto-heal using "dozens of weighted attributes", falling back to visual find. | /release-with-confidence |
| M10 | Maintenance | "Deterministic first, LLM when needed". | /release-with-confidence |
| M11 | Maintenance | Intelligent wait based on the app's historical loading behaviour. | /eliminate-manual-maintenance |
| M12 | Recovery | Mid-run test recovery with configurable autonomy: off, try-and-fail, or try-and-pass. | /active-coverage |
| M13 | Triage | Every failure is classified as regression, app change or environment noise, with evidence and a suggested next step: fix the test, file a bug, or dismiss. | /active-coverage, /solutions/developers |
| M14 | Triage | Interactive investigation: follow-up questions asked in the results view. | /active-coverage |
| M15 | Triage | One-click Jira issue filed with the failure analysis, screenshots, DOM snapshot and network activity. | /integrations/jira |
| M16 | Execution | Test Impact Analysis shown in the IDE, listing affected areas that have no coverage. | /active-coverage, /release-with-confidence |
| M17 | Execution | Unlimited parallel cloud execution. Cross-browser on Chrome, Firefox, Safari (WebKit) and Edge. | /cross-browser-testing |
| M18 | Execution | Unlimited local and CI-runner runs; credit-based cloud runs. | /pricing |
| M19 | Mobile | iOS simulators, Android emulators, and local Android devices over USB. Not physical iOS devices. | /mobile-app-testing |
| M20 | API | Postman import (Newman engine), schema and contract validation, API steps chained into UI flows, API-only end-to-end journeys. | /api-testing, /integrations/postman |
| M21 | Performance | Functional browser and API tests reused for load, with SLAs on response time, error rate, flow duration and Core Web Vitals, plus DataTables. | /performance-testing, /integrations/postman |
| M22 | Validation | Email, file, PDF, downloaded-file and database validation. | /release-with-confidence, /pricing |
| M23 | Data | Data-driven testing with data tables. | /release-with-confidence |
| M24 | Debugging | Local debugger for agents: a failed run is reproduced live in a Chrome session. | /mabl-mcp-server, /solutions/developers |
| M25 | MCP | Cloud MCP server over HTTP with OAuth or an API key. Claims "progressive disclosure, idempotent writes … streaming with keepalive". | /mabl-mcp-server, /release-with-confidence |
| M26 | CI/CD | GitHub checks and Actions, required checks, automatic GitHub issues; GitLab MR checks; Jenkins, Bitbucket Pipelines, Azure Pipelines, Bamboo, CircleCI, Octopus Deploy. | /integrations, /integrations/github |
| M27 | Test management | Sync with TestRail, Xray, Zephyr and Azure Test Plans; tests built from up to five test cases. | /deliver-evidence, /integrations/testrail |
| M28 | Evidence | Requirements traceability; per-step screenshots, DOM, network and decision rationale, retained 13 months. | /deliver-evidence |
| M29 | Reporting | Account-level dashboards; composite quality scores (pass rate, stability, reliability); flakiness reports; suite health; automatic, customisable failure categories. | /platform, /eliminate-manual-maintenance |
| M30 | Reporting | Results exported to BigQuery and webhooks. | /integrations, /solutions/developers |
| M31 | Enterprise | SOC 2 Type II, SSO/SAML, RBAC, and SLA-backed support (claims). | /platform |
| M32 | Commercial | 14-day trial with no credit card; credit-based pricing. | trial LP, /pricing |

## 2. APEX status against each item, and what v5 adds

**Status values used below:**
- **v4:** already BUILT+TESTED before v5.
- **v5:** built and tested in this change.
- **DESIGNED, PARTIAL or SCAFFOLD:** not complete.

| # | APEX v5 | Status |
|---|---|---|
| M1 / M2 | Intent compiler: natural language or acceptance criteria compile to DSL v4. It is deterministic and has a pluggable LLM provider. Batch compilation is supported. | v5 (deterministic). LLM provider DESIGNED: not called in this build. |
| M3 | Validate-then-replay before save: `authorAndVerify()` validates the test and replays it; only a passing test is returned for saving. | v5 |
| M4 | Recorder (v4), plus a **drag-and-drop visual test builder** in the console. | v4 + v5 |
| M5 / M6 | Agent governance: per-action policy (allow, approval or block), approval queue, and versioned instructions with scope. | v5 |
| M7 | Visual assertions are pixel- and SSIM-based (v4). Natural-language visual assertion needs a vision model. | v4 / DESIGNED |
| M8 | AI evaluation with graders and Wilson gating (v4). | v4 |
| M9 / M10 | Weighted multi-signal healing: 8 weighted signals, deterministic-first (v4). | v4 |
| M11 | **Learned wait:** the timeout comes from the p95 of historical load times, with a floor and a cap. | v5 |
| M12 | **Recovery autonomy:** off, try-and-fail or try-and-pass, set per run. | v5 |
| M13 | **Triage verdict:** regression, test_issue or environment, with a next step and evidence. It is built on the 5-class flake intelligence. | v5 |
| M14 | Interactive investigation through an LLM. | DESIGNED |
| M15 | **Issue payloads:** Jira and GitHub issues built from the triage, with evidence. | v5 (payloads; no live API call) |
| M16 | Impact analysis with coverage gaps (v4). | v4 |
| M17 | Parallel plan orchestration (v4), with only Chromium verified. | PARTIAL |
| M18 | Local, CLI and GitHub Actions runs (v4). | v4 |
| M19 | Appium. | SCAFFOLD |
| M20 | Postman import, schema and contract checks, API steps in UI tests (v4). | v4 |
| M21 | **Load from functional tests:** a DSL API test replayed by N virtual users, with SLA thresholds. | v5 |
| M22 | Email and PDF (v4); **`db_query` step** against PostgreSQL; **file download assertion**. | v4 + v5 |
| M23 | Datasets (v4). | v4 |
| M24 | Live debugger with edit-and-continue (v4). | v4 |
| M25 | MCP over stdio (v4) plus **MCP over streamable HTTP with bearer auth**. | v5 |
| M26 | **Workflow engine and visual drag-and-drop workflow builder**, with export to GitHub Actions, GitLab CI, Jenkins, Azure Pipelines, CircleCI and Bitbucket Pipelines. | v5 |
| M27 | **Test-management payloads:** TestRail runs, Xray executions and Zephyr executions. | v5 (payloads) |
| M28 | **Requirements traceability matrix** (v5) and hash-chained evidence (v4). | v5 |
| M29 | **Composite quality score:** pass rate, stability and reliability, with formulas shown. Suite health. | v5 |
| M30 | Signed webhooks (v4). BigQuery export is DESIGNED. | PARTIAL |
| M31 | SSO is SCAFFOLD. No certification is claimed. | SCAFFOLD |
| M32 | Not applicable: open repository. | n/a |
