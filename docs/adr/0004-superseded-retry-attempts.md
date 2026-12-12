# ADR-0004: Superseded retry attempts are kept as evidence but excluded from the outcome

Status: ACCEPTED (v4)

Context: `retry_block` and debugger retry-with-patch re-run steps. Counting earlier failed attempts made a passing retry report as failed; deleting them hid flakiness.

Decision: earlier attempts are marked `data.superseded = true` (and listed in `data.supersededAttempts`), kept in the evidence manifest, and excluded from the run outcome. Flake intelligence still counts them.

Consequences: honest outcome plus full audit trail; reports must render superseded attempts distinctly.
