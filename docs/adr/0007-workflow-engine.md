# ADR-0007: In-process DAG workflow engine with CI export

Status: ACCEPTED (v5)

Context: teams compose tests, gates, approvals and deploy hooks into release pipelines. They also already own a CI system (GitHub Actions, GitLab, Jenkins, Azure, CircleCI, Bitbucket) and will not replace it.

Decision:
- A workflow is versioned JSON: a DAG of typed nodes (`run_test`, `run_plan`, `impact`, `gate`, `approval`, `notify`, `http`, `condition`, `delay`, `set`) with edges `success`, `failure` or `always`.
- One engine (`services/workflow-engine`) runs it in two places:
  - in the control plane, with live SSE, approvals and signed webhooks;
  - in any CI system, through `apex workflow run`, which writes JUnit.
- `toCi()` generates the pipeline file, so the visual builder is the single source of truth.
- Conditions use a small expression grammar that is parsed, never evaluated, so there is no code injection.
- HTTP nodes only reach hosts on an allowlist.
- A workflow fails only when a failure has no handler: no `continueOnError` and no failure or always out-edge.

Consequences:
- There is no separate orchestrator to operate.
- Long-running durability (resume after a restart) is NOT provided yet. A run lives in the process that started it.
- Migration 0003 persists definitions and runs, but the in-memory repository (ADR-0005) does not use it yet.
