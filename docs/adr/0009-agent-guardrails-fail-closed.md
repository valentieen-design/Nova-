# ADR-0009: Agent guardrails fail closed, with separation of duties

Status: ACCEPTED (v5)

Context: AI agents (MCP clients, IDE agents, the auto-fixer) can create, edit and run tests. A careless or compromised agent must not be able to weaken what a test asserts or what a gate enforces.

Decision:
- Every agent action goes through `AgentGateway`, whose rules decide allow, approval or block.
  - The most specific rule wins.
  - On a tie, block wins.
  - An action that matches no rule needs human approval (fail closed).
- The defaults are:
  - reads and runs are allowed;
  - runs in production need approval;
  - create, edit, publish, apply_heal and file_issue need approval;
  - delete_test, change_assertion and change_gate are blocked.
- The requesting agent can never approve its own action. This is enforced in code, in the API and by a database CHECK constraint (migration 0003).
- The same rule applies to workflow approvals: the key that started a run cannot approve it unless it is an admin key.

Consequences:
- Some friction for agents.
- Every decision is audited in the hash chain.
