# ADR 0001: TypeScript on Node 22 native type stripping

Status: accepted (prototype phase)

## Context
v2 left the backend language open (TypeScript/NestJS or Go). The browser engine (Playwright), the DSL and the UI are TypeScript-native.

## Decision
Use TypeScript run directly by Node >= 22.18 type stripping. No build step in the prototype.
Constraint: erasable syntax only (no enums, no parameter properties, no namespaces).

## Consequences
+ One language from UI to runner; zero build latency; tests run in ~0.1s (unit).
- No type checking at runtime: add `tsc --noEmit` to CI before beta.
- Go remains an option for the scheduler and ingest if load tests show need.

## Evidence
Found during build: parameter properties fail under strip mode (ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX). Four classes fixed.
