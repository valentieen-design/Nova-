# engines/database

Status: IMPLEMENTED (v5; tested against PostgreSQL 16)

Backs the `db_query` step. It runs PostgreSQL queries inside a `BEGIN READ ONLY` transaction with a statement timeout. A static guard rejects a query unless it is a single SELECT or WITH statement. Rejected:
- multiple statements;
- data-modifying CTEs;
- SELECT INTO;
- row locks;
- sequence writes.

Comments and string literals are ignored by the guard. Parameters are bound, never interpolated, and connection strings are redacted from results.
