# ADR-0008: Deterministic-first natural-language authoring

Status: ACCEPTED (v5)

Context: users want to describe tests in plain language. A model that writes tests directly yields output that is not reproducible and is hard to review.

Decision:
- `engines/authoring` first compiles each sentence with a deterministic grammar.
- Every decision is explained, and every line it does not understand is reported rather than guessed.
- An optional `IntentModel` sees only those unrecognised lines.
- Model output is limited to a fixed set of safe step types and is re-validated.
- `authorAndVerify()` replays the test before it is accepted.
- Passwords become secret variables.
- A test with no assertion is reported and will fail: APEX never treats it as a pass.

Consequences:
- The same text always produces the same test, which can be reviewed as a diff.
- Coverage of phrasing is limited to the grammar plus the model fallback.
- The model path is tested only with a fake model. No live LLM call was made in this build.
