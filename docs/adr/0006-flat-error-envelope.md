# ADR-0006: Flat error envelope

Status: ACCEPTED (v4)

Context: v3 OpenAPI declared `{ error: { code, message } }` while v3 prose and code used a flat object (defect D9).

Decision: `{ code, message, retryable, details, correlationId }` everywhere; the contract was aligned to the implementation and validated with openapi-spec-validator.
