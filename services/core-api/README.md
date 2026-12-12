# services/core-api

Status: IMPLEMENTED (v4, tested — see tests/)

Control-plane HTTP API (contracts/openapi/apex.v1.yaml): scoped sha256 API keys, token-bucket rate limit, Idempotency-Key replay, correlation ids, flat error envelope, async runs on the run state machine, SSE with Last-Event-ID resume, heal review queue, auto-fix, hash-chained audit, serves apps/web with strict CSP. Repository is in-memory (ADR-0005); PostgreSQL repository is designed (migrations 0001+0002) but NOT implemented.
