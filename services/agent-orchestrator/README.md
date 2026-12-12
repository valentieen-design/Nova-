# services/agent-orchestrator

Status: IMPLEMENTED (v5 guardrails, approval queue, instructions; tested). Durable agent task scheduling is NOT built.

Agent guardrails (fail closed; most specific rule wins; block wins ties), an action queue with separation of duties, and layered agent instructions with platform rules first. See ADR-0009.
