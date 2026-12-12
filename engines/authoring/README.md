# engines/authoring

Status: IMPLEMENTED (v5; deterministic grammar tested. The model fallback is tested with a fake model only.)

Compiles plain-language instructions into validated APEX tests, explaining each decision and reporting every line it did not understand. Used by the web Test builder, `POST /v1/authoring/compile`, `apex author` and the MCP `author_test` tool.

See ADR-0008.
