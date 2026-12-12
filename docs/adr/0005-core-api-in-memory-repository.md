# ADR-0005: core-api ships with an in-memory repository behind an interface

Status: ACCEPTED (v4) — PostgreSQL repository NOT IMPLEMENTED

Context: the schema (0001 + 0002, RLS on 39 tables) is verified on PostgreSQL 16, but wiring a pooled, tenant-scoped (`SET app.tenant_id`) repository is a separate work item.

Decision: `createCoreApi({ repo })` takes a repository object; the default is in-memory. All integration tests run against it.

Consequences: state is lost on restart; not production-ready. Next step: PG repository that sets `app.tenant_id` per transaction and re-runs tests/integration against it.
